// Server の口（D2a。docs/design/discord.md §2・§3.4・§6・§8 の D2a の行）。要求元の見分けは偽を入れて切り替える。
// via=discord の承認の 3 項目の照合（403 の 4 通り）・カードの登録・右腕の承認系 403・止め手（off の間は discord と hand が全部 403・再起動をまたぐ）。
// id は明らかな偽物。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { boot, type Running } from "../../src/main.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import { FakeRuntime, type FakeStep } from "../../src/runtime/fake.ts";
import { san } from "../cli/cli.ts";
import { FakeScopes, USAGE } from "../helpers/harness.ts";
import { asClaude, startApp, until, type App, type CallOpts } from "./app.ts";

const OWNER_ID = "90001";
const OTHER_ID = "90002";
const MESSAGE_ID = "90003";
const DISCORD: PeerOrigin = { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
const HAND: PeerOrigin = { kind: "door", via: "hand", unit: "self-agent-next-hand.service" };
const OUTSIDE: PeerOrigin = { kind: "outside" };

let app: App | undefined;
let second: Running | undefined;
afterEach(async () => {
  await second?.close();
  second = undefined;
  await app?.close();
  app = undefined;
});

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const askTurn: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "text", text: "しました" } }, DONE], deny: [DONE] },
];

type Peer = { current: PeerOrigin };

async function start(o: { owner?: boolean; turns?: FakeStep[][] } = {}): Promise<{ app: App; peer: Peer }> {
  const peer: Peer = { current: OUTSIDE };
  const a = await startApp({ turns: o.turns ?? [askTurn] }, {
    boot: { peer: async () => peer.current },
    ...(o.owner === false ? {} : { config: { discord: { owner_user_id: OWNER_ID, guild_id: "90004" } } }),
  });
  return { app: a, peer };
}

// 要求元を切り替えて、ソケットで 1 回呼ぶ（呼んだ後は外に戻す）。
async function as(a: App, peer: Peer, who: PeerOrigin, method: string, path: string, o: CallOpts = {}) {
  peer.current = who;
  try {
    return await a.call(method, path, { via: "socket", ...o });
  } finally {
    peer.current = OUTSIDE;
  }
}

async function setEnabled(a: App, enabled: boolean): Promise<void> {
  const r = await a.call("POST", "/api/discord", { via: "socket", body: { enabled } });
  assert.equal(r.status, 200, r.text);
}

async function pendingApproval(a: App): Promise<string> {
  const p = await a.project();
  await a.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "push" } });
  await until(async () => (await a.call("GET", "/api/inbox", { via: "socket" })).json.waiting.length === 1, "承認待ち");
  return (await a.call("GET", "/api/inbox", { via: "socket" })).json.waiting[0].approval.id;
}

// 押した人の id の SHA-256 の頭 8 字（audit に残る形）
function head8(v: string): string {
  return createHash("sha256").update(v, "utf8").digest("hex").slice(0, 8);
}

// 口は A17 の input_sha256 を持ち回るだけ。台帳の生の文字列の SHA-256 と同じ事も確かめる
async function viewHash(a: App, id: string): Promise<string> {
  const h = (await a.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.input_sha256 as string;
  assert.equal(h, inputHash(a, id));
  return h;
}

function inputHash(a: App, id: string): string {
  const row = a.running.ctx.db.prepare("SELECT input FROM approvals WHERE id = ?").get(id) as { input: string };
  return createHash("sha256").update(row.input, "utf8").digest("hex");
}

const CARD = { message_id: MESSAGE_ID, content_sha256: "a".repeat(64) };

test("via=discord: 押した人・登録したカード・input のハッシュが合えば許せる。決めた入口は discord で残る", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD })).status, 204);
  const r = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, {
    body: { behavior: "allow", actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: await viewHash(app, id) },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "allowed");
  assert.equal(r.json.via, "discord");
  const audits = app.running.ctx.db.prepare("SELECT via, action FROM audit WHERE target = ? ORDER BY seq").all(id).map((x) => ({ ...x }));
  assert.deepEqual(audits.filter((x) => x.via === "discord"), [{ via: "discord", action: "approval.card" }, { via: "discord", action: "approval.allow" }]);
});

test("via=discord の 403（§3.4 の 4 通り）: 別人の id・別の投稿・違うハッシュ・unit 名が前方一致だけ。audit には外れた項目の種類だけ", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD })).status, 204);
  const good = { behavior: "allow", actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: inputHash(app, id) };
  const cases: [Record<string, unknown>, string][] = [
    [{ ...good, actor_user_id: OTHER_ID }, "actor"],
    [{ ...good, message_id: "90005" }, "message"],
    [{ ...good, input_sha256: "b".repeat(64) }, "input"],
  ];
  for (const [body] of cases) {
    const r = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body });
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.json.error.code, "discord_mismatch");
  }
  // unit 名が前方一致だけ（見分けで suspect）→ どの API も 403
  const prefix: PeerOrigin = { kind: "suspect", unit: "self-agent-next-discord-x.service", reason: "unit 名が前方一致だけ" };
  for (const [m, path, body] of [["POST", `/api/approvals/${id}/decision`, good], ["GET", "/api/health", undefined], ["GET", "/api/sessions", undefined]] as const) {
    const r = await as(app, s.peer, prefix, m, path, body ? { body } : {});
    assert.equal(r.status, 403, path);
    assert.equal(r.json.error.code, "origin_suspect");
  }
  assert.equal((await app.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status, "pending");
  const rows = app.running.ctx.db.prepare("SELECT via, detail FROM audit WHERE action = 'approval.refuse_discord' ORDER BY seq").all() as { via: string; detail: string }[];
  assert.deepEqual(rows.map((x) => [x.via, JSON.parse(x.detail)]), cases.map(([body, why]) => ["discord", { reasons: [why], actor: head8(body.actor_user_id as string) }]));
  // 値（id・ハッシュ）は audit のどこにも残らない
  const all = JSON.stringify(app.running.ctx.db.prepare("SELECT action, detail FROM audit").all());
  for (const v of [OWNER_ID, OTHER_ID, MESSAGE_ID, "90005", "b".repeat(64), "a".repeat(64)]) assert.ok(!all.includes(v), v);
  // 合っていれば通る（断った後も決まっていない）
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: good })).status, 200);
});

test("via=discord: 3 項目が欠ければ 403（missing。audit に残る）・カードが未登録なら 403（card_unregistered）・ほかの入口は 3 項目を付けられない", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  const hash = inputHash(app, id);
  const missing = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow", actor_user_id: OWNER_ID, message_id: MESSAGE_ID } });
  assert.equal(missing.status, 403);
  assert.equal(missing.json.error.code, "discord_mismatch");
  const none = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" } });
  assert.equal(none.json.error.code, "discord_mismatch");
  const bad = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow", actor_user_id: 1, message_id: MESSAGE_ID, input_sha256: hash } });
  assert.equal(bad.json.error.code, "discord_mismatch");
  const unreg = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow", actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: hash } });
  assert.equal(unreg.status, 403);
  assert.equal(unreg.json.error.code, "discord_mismatch");
  const rows = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE action = 'approval.refuse_discord' ORDER BY seq").all() as { detail: string }[];
  assert.deepEqual(rows.map((x) => JSON.parse(x.detail)), [
    { reasons: ["missing"], actor: head8(OWNER_ID) }, { reasons: ["missing"] }, { reasons: ["missing"] },
    { reasons: ["card_unregistered"], actor: head8(OWNER_ID) },
  ]);
  assert.equal((await app.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status, "pending");
  const cli = await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow", actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: hash } });
  assert.equal(cli.status, 422);
});

test("owner の id が未設定なら、via=discord の承認は全部 403。san status は設定済みかどうかだけ（値は出さない）", async () => {
  const s = await start({ owner: false });
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD })).status, 204);
  const r = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, {
    body: { behavior: "deny", actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: inputHash(app, id) },
  });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "discord_owner_unset");
  assert.deepEqual((await app.call("GET", "/api/status", { via: "socket" })).json.discord, { enabled: true, owner_set: false, pin: "unset" });
  const st = await san(app, ["status"]);
  assert.equal(st.code, 0);
  assert.ok(st.out.some((l) => l === "Discord on · オーナーの id 未設定"), st.text);
  assert.ok(st.out.some((l) => l === "承認 オートモード（auto）"), st.text);   // D5b: 設定の claude.permission_mode（既定 auto）
  await app.close();

  const t = await start();
  app = t.app;
  assert.deepEqual((await app.call("GET", "/api/status", { via: "socket" })).json.discord, { enabled: false, owner_set: true, pin: "unset" });
  const st2 = await san(app, ["--json", "status"]);
  assert.ok(!st2.text.includes(OWNER_ID));
  assert.equal(st2.json.permission_mode, "auto");
  // 口が起動時に読む口は via=discord だけ（開けた時）
  assert.equal((await as(app, t.peer, DISCORD, "GET", "/api/discord/config")).json.error.code, "discord_off");
  await setEnabled(app, true);
  assert.deepEqual((await as(app, t.peer, DISCORD, "GET", "/api/discord/config")).json, { owner_user_id: OWNER_ID, guild_id: "90004" });
  assert.equal((await app.call("GET", "/api/discord/config", { via: "socket" })).json.error.code, "discord_only");
});

test("カードの登録: via=discord だけ・先勝ち・1 承認に 1 つ・決まった後は 409・形の違う値は 422", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  assert.equal((await app.call("POST", `/api/approvals/${id}/card`, { via: "socket", body: CARD })).json.error.code, "discord_only");
  assert.equal((await as(app, s.peer, HAND, "POST", `/api/approvals/${id}/card`, { body: CARD })).json.error.code, "discord_only");
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: { ...CARD, message_id: "x1" } })).status, 422);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: { ...CARD, content_sha256: "A".repeat(64) } })).status, 422);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD })).status, 204);
  const again = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: { ...CARD, message_id: "90005" } });
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, "card_exists");
  const row = app.running.ctx.db.prepare("SELECT card_message_id FROM approvals WHERE id = ?").get(id) as { card_message_id: string };
  assert.equal(row.card_message_id, MESSAGE_ID);
  assert.equal((await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "deny" } })).status, 200);
  const late = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD });
  assert.equal(late.json.error.code, "already_decided");
  assert.equal((await as(app, s.peer, DISCORD, "POST", "/api/approvals/a404/card", { body: CARD })).status, 404);
});

test("右腕（via=hand）: 承認・答え・設定・端末・discord の切り替えは 403。起こす・送る・続けるは札が無ければ 403。一覧・読む・止める（ターンの元の発言つき）は通る", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  const p = (await app.call("GET", "/api/projects", { via: "socket" })).json[0];
  const sid = (await app.call("GET", "/api/sessions", { via: "socket" })).json[0].id;
  const notice = (await app.call("GET", "/api/inbox", { via: "socket" })).json.waiting[0].id;
  const forbidden: [string, string, unknown?][] = [
    ["POST", `/api/approvals/${id}/decision`, { behavior: "allow" }],
    ["POST", `/api/approvals/${id}/decision`, { behavior: "deny" }],
    ["GET", `/api/approvals/${id}`],
    ["POST", `/api/approvals/${id}/card`, CARD],
    ["POST", "/api/projects", { name: "x", path: app.workDir }],
    ["PATCH", `/api/projects/${p.id}`, { policy: {} }],
    ["POST", "/api/devices/pair-code"],
    ["GET", "/api/devices"],
    ["DELETE", "/api/devices/d1"],
    ["POST", "/api/discord", { enabled: false }],
    ["GET", "/api/discord/config"],
    ["POST", `/api/notices/${notice}/ack`],
    ["POST", `/api/sessions/${sid}/cancel-retry`],
    ["GET", "/api/status"],
    ["GET", "/api/health"],
    ["GET", "/api/cache-check"],
    ["GET", "/api/events"],
  ];
  for (const [m, path, body] of forbidden) {
    const r = await as(app, s.peer, HAND, m, path, body === undefined ? {} : { body });
    assert.equal(r.status, 403, `${m} ${path}`);
    assert.ok(["hand_forbidden", "discord_only"].includes(r.json.error.code), `${m} ${path} ${r.json.error.code}`);
  }
  for (const [m, path, body] of [["POST", "/api/sessions", { project_id: p.id, text: "x" }], ["POST", `/api/sessions/${sid}/messages`, { text: "x" }], ["POST", `/api/sessions/${sid}/continue`]] as const) {
    const r = await as(app, s.peer, HAND, m, path, body === undefined ? {} : { body });
    assert.equal(r.status, 403, `${m} ${path}`);
    assert.equal(r.json.error.code, "grant_required");
  }
  for (const path of ["/api/sessions", `/api/sessions/${sid}`, `/api/sessions/${sid}/lines`, "/api/projects", "/api/inbox"]) {
    assert.equal((await as(app, s.peer, HAND, "GET", path)).status, 200, path);
  }
  assert.equal((await app.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status, "pending");
  // 止めるは札なしで通る（§2.1）。ただしターンの元の発言（turn）が要る（D9b。報告のターンは報告したセッションだけ）
  assert.equal((await as(app, s.peer, HAND, "POST", `/api/sessions/${sid}/stop`)).json.error.code, "hand_turn_unknown");
  await as(app, s.peer, HAND, "GET", "/api/hand/messages?wait=0");   // 右腕が生きている
  const g = await as(app, s.peer, DISCORD, "POST", "/api/grants", { body: { actor_user_id: OWNER_ID, message_id: "90700", text: "止めて" } });
  assert.equal((await as(app, s.peer, DISCORD, "POST", "/api/hand/messages", { body: { message_id: "90700", channel_id: "90600", text: "止めて", grant: g.json.grant } })).status, 202);
  const stop = await as(app, s.peer, HAND, "POST", `/api/sessions/${sid}/stop`, { body: { turn: "90700" } });
  assert.equal(stop.status, 200, stop.text);
  const audit = app.running.ctx.db.prepare("SELECT action FROM audit WHERE via = 'hand' ORDER BY seq").all().map((x) => x.action);
  // 承認は経路の段で断った（残らない）。札なしの 3 回は札の断り（D2b）として残る
  assert.deepEqual(audit, ["grant.refuse", "grant.refuse", "grant.refuse", "turn.stop"]);
});

test("Discord の口（via=discord）: 設定系（プロジェクト・端末・discord の切り替え）は 403。読む API は通る", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  await pendingApproval(app);
  const p = (await app.call("GET", "/api/projects", { via: "socket" })).json[0];
  for (const [m, path, body] of [
    ["POST", "/api/projects", { name: "x", path: app.workDir }], ["PATCH", `/api/projects/${p.id}`, { policy: {} }],
    ["POST", "/api/devices/pair-code", undefined], ["GET", "/api/devices", undefined], ["DELETE", "/api/devices/d1", undefined],
    ["POST", "/api/discord", { enabled: false }],
  ] as const) {
    const r = await as(app, s.peer, DISCORD, m, path, body === undefined ? {} : { body });
    assert.equal(r.status, 403, `${m} ${path}`);
    assert.equal(r.json.error.code, "discord_forbidden");
  }
  for (const path of ["/api/health", "/api/status", "/api/inbox", "/api/sessions", "/api/projects"]) {
    assert.equal((await as(app, s.peer, DISCORD, "GET", path)).status, 200, path);
  }
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.enabled, true, "口からは切り替えられていない");
});

test("入口の申告（X-San-Via）: 要求元と合わなければ 403。合えば通る", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  assert.equal((await app.call("GET", "/api/sessions", { via: "socket", headers: { "X-San-Via": "discord" } })).json.error.code, "via_mismatch");
  assert.equal((await as(app, s.peer, HAND, "GET", "/api/sessions", { headers: { "X-San-Via": "cli" } })).json.error.code, "via_mismatch");
  assert.equal((await as(app, s.peer, HAND, "GET", "/api/sessions", { headers: { "X-San-Via": "discord" } })).json.error.code, "via_mismatch");
  assert.equal((await app.call("GET", "/api/sessions", { headers: { "X-San-Via": "discord" } })).json.error.code, "via_mismatch");   // TCP
  assert.equal((await as(app, s.peer, DISCORD, "GET", "/api/sessions", { headers: { "X-San-Via": "discord" } })).status, 200);
  assert.equal((await app.call("GET", "/api/sessions", { via: "socket", headers: { "X-San-Via": "cli" } })).status, 200);
});

test("止め手: 入れた時は off。off の間は discord と hand の全部の API が 403 discord_off。on で開き、再起動をまたいで残る", async () => {
  const s = await start();
  app = s.app;
  const paths: [string, string, unknown?][] = [
    ["GET", "/api/health"], ["GET", "/api/status"], ["GET", "/api/inbox"], ["GET", "/api/sessions"], ["GET", "/api/projects"],
    ["GET", "/api/events"], ["GET", "/api/discord/config"], ["POST", "/api/approvals/a1/card", CARD],
    ["POST", "/api/approvals/a1/decision", { behavior: "allow" }], ["POST", "/api/discord", { enabled: true }],
  ];
  const allOff = async (): Promise<void> => {
    for (const who of [DISCORD, HAND]) {
      for (const [m, path, body] of paths) {
        const r = await as(app!, s.peer, who, m, path, body === undefined ? {} : { body });
        assert.equal(r.status, 403, `${who.kind} ${m} ${path}`);
        assert.equal(r.json.error.code, "discord_off", `${m} ${path}`);
      }
    }
  };
  await allOff();
  // 普通のシェル（CLI）は今までどおり
  assert.equal((await app.call("GET", "/api/sessions", { via: "socket" })).status, 200);
  assert.equal((await san(app, ["discord", "on"])).code, 0);
  assert.equal(app.doors.calls, 0, "on では unit を止めない");
  assert.equal((await as(app, s.peer, DISCORD, "GET", "/api/health")).status, 200);
  assert.equal((await as(app, s.peer, HAND, "GET", "/api/sessions")).status, 200);
  app.doors.result = { stopped: ["self-agent-next-discord.service"], failed: [] };
  const off = await san(app, ["discord", "off"]);
  assert.equal(off.code, 0, off.err.join("\n"));
  assert.deepEqual(off.out, ["Discord と右腕を止めた（API は全部 403）", "止めた self-agent-next-discord.service"]);
  assert.equal(app.doors.calls, 1);
  await allOff();
  const acts = app.running.ctx.db.prepare("SELECT via, action FROM audit WHERE action LIKE 'discord.%' ORDER BY seq").all().map((x) => ({ ...x }));
  assert.deepEqual(acts, [{ via: "cli", action: "discord.on" }, { via: "cli", action: "discord.off" }]);

  // 再起動をまたぐ: off のまま上がり、on にしてもう一度上げ直すと on のまま
  const reboot = async (): Promise<void> => {
    await (second ?? app!.running).close();
    const fake = new FakeRuntime({ turns: [] }, app!.clock);
    second = await boot({
      env: app!.env, clock: app!.clock, port: 0, webDir: join(app!.tmp.dir, "web"), peer: async () => s.peer.current,
      parts: { scopes: () => new FakeScopes(), doors: () => app!.doors, runtimes: () => [asClaude(fake)] },
    });
  };
  await reboot();
  await allOff();
  assert.equal((await san(app, ["discord", "on"])).code, 0);
  await reboot();
  assert.equal((await as(app, s.peer, DISCORD, "GET", "/api/health")).status, 200);
  assert.equal((await san(app, ["--json", "status"])).json.discord.enabled, true);
});

test("san discord off|on: 印（SAN_TURN）が在れば 3 で届かない。Server は基盤の子・確かめられない要求元を断る。使い方の誤りは 2", async () => {
  const s = await start({ turns: [] });
  app = s.app;
  for (const turn of ["t1", ""]) {
    const r = await san(null, ["discord", "off"], { env: { SAN_TURN: turn }, socketPath: "/nonexistent/san.sock" });
    assert.equal(r.code, 3);
  }
  s.peer.current = { kind: "turn", unit: "san-sv1-t1.scope" };
  assert.equal((await san(app, ["discord", "on"])).code, 3);
  s.peer.current = { kind: "unknown", reason: "ss が無い" };
  assert.equal((await san(app, ["discord", "on"])).code, 3);
  s.peer.current = OUTSIDE;
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.enabled, false);
  assert.equal((await san(app, ["discord"])).code, 2);
  assert.equal((await san(app, ["discord", "maybe"])).code, 2);
  assert.equal((await san(app, ["discord", "on", "x"])).code, 2);
  // TCP からは無い（ソケットだけ）
  assert.equal((await app.call("POST", "/api/discord", { body: { enabled: true } })).status, 404);
  assert.equal((await app.call("POST", "/api/discord", { via: "socket", body: { enabled: "yes" } })).status, 422);
});

// 見分けが確かめられない（unknown）ソケットの要求: A1・A3（最小）・A28 の止める側のほかは全部 403（PR #76 のレビューの Blocker）
test("要求元が unknown: health・status（最小）・discord off のほかは全部 403。discord on も受けない", async () => {
  const s = await start();
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  const p = (await app.call("GET", "/api/projects", { via: "socket" })).json[0];
  const sid = (await app.call("GET", "/api/sessions", { via: "socket" })).json[0].id;
  const notice = (await app.call("GET", "/api/inbox", { via: "socket" })).json.waiting[0].id;
  const UNKNOWN: PeerOrigin = { kind: "unknown", reason: "相手が定まらない" };
  const all: [string, string, unknown?][] = [
    ["GET", "/api/inbox"], ["POST", `/api/notices/${notice}/ack`], ["GET", "/api/projects"],
    ["POST", "/api/projects", { name: "x", path: app.workDir }], ["PATCH", `/api/projects/${p.id}`, { policy: {} }],
    ["GET", "/api/sessions"], ["POST", "/api/sessions", { project_id: p.id, text: "x" }], ["GET", `/api/sessions/${sid}`],
    ["GET", `/api/sessions/${sid}/lines`], ["POST", `/api/sessions/${sid}/messages`, { text: "x" }], ["POST", `/api/sessions/${sid}/stop`],
    ["POST", `/api/sessions/${sid}/continue`], ["POST", `/api/sessions/${sid}/cancel-retry`], ["GET", `/api/approvals/${id}`],
    ["POST", `/api/approvals/${id}/decision`, { behavior: "allow" }], ["GET", "/api/events"], ["GET", "/api/cache-check"],
    ["GET", "/api/devices"], ["DELETE", "/api/devices/d1"], ["POST", "/api/devices/pair-code"],
    ["POST", `/api/approvals/${id}/card`, CARD], ["GET", "/api/discord/config"], ["POST", "/api/discord", { enabled: true }],
  ];
  for (const [m, path, body] of all) {
    const r = await as(app, s.peer, UNKNOWN, m, path, body === undefined ? {} : { body });
    assert.equal(r.status, 403, `${m} ${path}`);
    assert.equal(r.json.error.code, "origin_unknown", `${m} ${path}`);
  }
  assert.equal((await as(app, s.peer, UNKNOWN, "GET", "/api/health")).status, 200);
  const st = await as(app, s.peer, UNKNOWN, "GET", "/api/status");
  assert.equal(st.status, 200);
  assert.deepEqual(st.json, { peer_check: "ok", discord: { enabled: true } });
  assert.equal((await app.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status, "pending");
  // 止める側は通る（見分けが壊れた時の退き先）
  s.peer.current = UNKNOWN;
  assert.equal((await san(app, ["discord", "off"])).code, 0);
  assert.equal(app.doors.calls, 1);
  // 既に off なら、audit も unit の停止も無し
  assert.equal((await san(app, ["discord", "off"])).code, 0);
  assert.equal(app.doors.calls, 1);
  assert.equal((await san(app, ["discord", "on"])).code, 3);
  s.peer.current = OUTSIDE;
  const offs = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE action = 'discord.off'").all() as { detail: string }[];
  assert.deepEqual(offs.map((x) => JSON.parse(x.detail)), [{ origin: "unknown" }]);
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.enabled, false);
});

test("見分けが壊れている（自己診断が broken）間は、旗が on でも discord・hand を断る", async (t) => {
  t.mock.method(console, "error", () => {});
  const peer: Peer = { current: { kind: "unknown", reason: "fd が取れない" } };
  app = await startApp({ turns: [] }, { boot: { peer: async () => peer.current } });
  peer.current = OUTSIDE;
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.peer_check, "broken");
  await setEnabled(app, true);
  for (const who of [DISCORD, HAND]) {
    peer.current = who;
    const r = await app.call("GET", "/api/sessions", { via: "socket" });
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "peer_broken");
  }
});

test("D5b: san status に設定の claude.permission_mode が出る（cards は目立たせる）", async () => {
  const app = await startApp({ turns: [askTurn] }, { config: { claude: { permission_mode: "cards" } } });
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.permission_mode, "cards");
  const st = await san(app, ["status"]);
  assert.ok(st.out.some((l) => l.includes("全部カード（cards）")), st.text);
  await app.close();
});

test("via=discord は PIN が未設定なら危険の印の付いた承認を許せない（confirm 無しは 409・confirm:true でも 403 pin_unset・audit に残る）。断るは通る", async () => {
  const danger: FakeStep[] = [
    { emit: { type: "started", conversationId: "c1" } },
    { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "gh repo delete foo/bar --yes" } } },
    { waitAnswer: "r1", allow: [DONE], deny: [DONE] },
  ];
  const s = await start({ turns: [danger] });
  app = s.app;
  await setEnabled(app, true);
  const id = await pendingApproval(app);
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: CARD })).status, 204);
  const good = { actor_user_id: OWNER_ID, message_id: MESSAGE_ID, input_sha256: inputHash(app, id) };
  const noConfirm = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow", ...good } });
  assert.equal(noConfirm.status, 409, noConfirm.text);
  assert.equal(noConfirm.json.error.code, "confirm_required");
  for (const body of [{ behavior: "allow", confirm: true, ...good }, { behavior: "allow", confirm: true, pin: "246813", ...good }]) {
    const r = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.error.code, "pin_unset");
  }
  assert.equal((await app.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status, "pending");
  const refused = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE target = ? AND action = 'approval.refuse_pin'").all(id) as { detail: string }[];
  assert.equal(refused.length, 1, "同じ承認・同じ理由の未設定の断りは 1 分に 1 行");
  assert.ok(refused.every((x) => JSON.parse(x.detail).reason === "pin_unset"));
  // pin は危険の印の allow の時だけ（断るに付ければ 422）
  assert.equal((await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "deny", pin: "246813", ...good } })).status, 422);
  const d = await as(app, s.peer, DISCORD, "POST", `/api/approvals/${id}/decision`, { body: { behavior: "deny", ...good } });
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.status, "denied");
});
