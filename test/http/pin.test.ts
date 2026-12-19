// PIN（D8。docs/design/discord.md §6 の PIN・§8 の D8 の受け入れ「PIN なし・違いは 403。5 回で閉じる。口のログに無い」）の Server と CLI。
// san pin set|clear|status|unlock（端末から 2 回・普通のシェルからだけ）／A18 の via=discord・危険の印の allow の PIN の照合（未設定・無い・違い・
// カード 1 枚で 3 回・続けて 5 回で閉じる・閉じた後は正しくても 403・unlock で開く・再起動をまたぐ・成功で 0）／他人の押下は数えない／
// 危険でない承認と CLI の --danger は今までどおり／台帳と audit に PIN の値が無い。要求元は偽で切り替える。PIN と id は明らかな偽物。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { judge } from "../../src/approvals/rules.ts";
import { boot, type Running } from "../../src/main.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import { FakeRuntime, type FakeStep } from "../../src/runtime/fake.ts";
import { san } from "../cli/cli.ts";
import { FakeScopes, USAGE } from "../helpers/harness.ts";
import { asClaude, fakeClockOf, startApp, until, type App, type CallOpts } from "./app.ts";

const OWNER_ID = "90001";
const OTHER_ID = "90002";
const PIN = "test-pin-qwxz";        // 作り物（16 進の字でない字を含むので、台帳の値の中に偶然は出ない）
const WRONG = "test-pin-wrong";
const DISCORD: PeerOrigin = { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
const HAND: PeerOrigin = { kind: "door", via: "hand", unit: "self-agent-next-hand.service" };
const TURN: PeerOrigin = { kind: "turn", unit: "san-sv1-t1.scope" };
const UNKNOWN: PeerOrigin = { kind: "unknown", reason: "ss が無い" };
const OUTSIDE: PeerOrigin = { kind: "outside" };
const DANGER = "gh repo delete foo/bar --yes";

let app: App | undefined;
let second: Running | undefined;
afterEach(async () => {
  await second?.close();
  second = undefined;
  await app?.close();
  app = undefined;
});

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
// 承認を順に出す（どの答えでも次へ）
function chain(cmds: string[], i = 0): FakeStep[] {
  if (i >= cmds.length) return [DONE];
  const id = `r${i + 1}`;
  const rest = chain(cmds, i + 1);
  return [{ emit: { type: "permission_request", requestId: id, tool: "Bash", input: { command: cmds[i]! } } }, { waitAnswer: id, allow: rest, deny: rest }];
}

type Peer = { current: PeerOrigin };

async function start(turns: FakeStep[][]): Promise<{ app: App; peer: Peer }> {
  const peer: Peer = { current: OUTSIDE };
  const a = await startApp({ turns }, { boot: { peer: async () => peer.current }, config: { discord: { owner_user_id: OWNER_ID, guild_id: "90004" } } });
  const r = await a.call("POST", "/api/discord", { via: "socket", body: { enabled: true } });
  assert.equal(r.status, 200, r.text);
  return { app: a, peer };
}

async function as(a: App, peer: Peer, who: PeerOrigin, method: string, path: string, o: CallOpts = {}) {
  peer.current = who;
  try {
    return await a.call(method, path, { via: "socket", ...o });
  } finally {
    peer.current = OUTSIDE;
  }
}

// 次の承認待ち（seen に無い物）を待ち、カードを登録して、via=discord の本文の 3 項目を返す
let nextMessage = 91000;
async function nextCard(a: App, peer: Peer, seen: Set<string>): Promise<{ id: string; proof: Record<string, string> }> {
  let id = "";
  await until(async () => {
    const w = (await a.call("GET", "/api/inbox", { via: "socket" })).json.waiting as { approval?: { id: string; status: string } }[];
    id = w.find((n) => n.approval?.status === "pending" && !seen.has(n.approval.id))?.approval?.id ?? "";
    return id !== "";
  }, "承認待ち");
  seen.add(id);
  const messageId = String(nextMessage++);
  assert.equal((await as(a, peer, DISCORD, "POST", `/api/approvals/${id}/card`, { body: { message_id: messageId, content_sha256: "a".repeat(64) } })).status, 204);
  const hash = (await a.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.input_sha256 as string;
  return { id, proof: { actor_user_id: OWNER_ID, message_id: messageId, input_sha256: hash } };
}

const pinState = async (a: App): Promise<{ state: string; fails: number }> => (await a.call("GET", "/api/pin", { via: "socket" })).json;
const status = async (a: App, id: string): Promise<string> => (await a.call("GET", `/api/approvals/${id}`, { via: "socket" })).json.status;

// 端末から読む代わり（打つ順に返す）
const typed = (...xs: string[]) => {
  const q = [...xs];
  return async (): Promise<string> => q.shift() ?? "";
};

test("san pin set|status|clear|unlock: 端末から 2 回・引数に取らない・形の誤りは値を出さない・台帳は scrypt の値だけ・audit は成否だけ", async () => {
  const s = await start([]);
  app = s.app;
  let r = await san(app, ["--json", "pin", "status"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.deepEqual(r.json, { state: "unset", fails: 0, fails_max: 5, card_fails_max: 3, set_at: null, locked_at: null });
  assert.deepEqual((await san(app, ["pin", "status"])).out, ["PIN: 未設定（Discord から危険の印は許せない）"]);
  // 端末でない（readSecret が無い）・引数に PIN を渡す・2 回が違う → 使い方の誤り（2）。Server に届かない
  assert.equal((await san(app, ["pin", "set"])).code, 2);
  assert.equal((await san(app, ["pin", "set", PIN], { readSecret: typed(PIN, PIN) })).code, 2);
  r = await san(app, ["pin", "set"], { readSecret: typed(PIN, WRONG) });
  assert.equal(r.code, 2);
  assert.match(r.err.join("\n"), /2 回の PIN が違う/);
  // 形: 6 桁未満の数字・8 字未満・前後の空白 → 422。文に値を出さない
  for (const bad of ["12345", "abc-123", ` ${PIN}`]) {
    r = await san(app, ["pin", "set"], { readSecret: typed(bad, bad) });
    assert.equal(r.code, 1, bad);
    assert.ok(!r.err.join("\n").includes(bad.trim()), r.err.join("\n"));
  }
  assert.equal((await pinState(app)).state, "unset");
  // 6 桁の数字は通る・8 字以上も通る
  r = await san(app, ["pin", "set"], { readSecret: typed("135790", "135790") });
  assert.equal(r.code, 0, r.err.join("\n"));
  r = await san(app, ["pin", "set"], { readSecret: typed(PIN, PIN) });
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.deepEqual(r.out, ["PIN を決めた（違えた数を 0 に・閉じていれば開けた）"]);
  assert.deepEqual((await san(app, ["pin", "status"])).out, ["PIN: 決めてある（続けて違えた数 0/5）"]);
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.pin, "set");
  const row = app.running.ctx.db.prepare("SELECT pin_hash, pin_salt, pin_params FROM servers").get() as { pin_hash: string; pin_salt: string; pin_params: string };
  assert.match(row.pin_hash, /^[0-9a-f]{64}$/);
  assert.match(row.pin_salt, /^[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(row.pin_params), { N: 32768, r: 8, p: 1, len: 32 });
  // 閉じていても set で開く（数は 0）
  app.running.ctx.db.prepare("UPDATE servers SET pin_fails = 5, pin_locked_at = 1").run();
  assert.deepEqual((await san(app, ["pin", "status"])).out, ["PIN: 閉じている（続けて 5 回違えた）。san pin unlock で開ける"]);
  assert.equal((await san(app, ["pin", "set"], { readSecret: typed(PIN, PIN) })).code, 0);
  assert.deepEqual(await pinState(app), { ...(await pinState(app)), state: "set", fails: 0 });
  // unlock・clear
  app.running.ctx.db.prepare("UPDATE servers SET pin_fails = 5, pin_locked_at = 1").run();
  assert.deepEqual((await san(app, ["pin", "unlock"])).out, ["Discord からの危険の許しを開けた（違えた数を 0 に）"]);
  assert.equal((await pinState(app)).state, "set");
  assert.deepEqual((await san(app, ["pin", "clear"])).out, ["PIN を消した（Discord から危険の印は許せない）"]);
  assert.equal((await pinState(app)).state, "unset");
  assert.equal((app.running.ctx.db.prepare("SELECT pin_hash FROM servers").get() as { pin_hash: string | null }).pin_hash, null);
  assert.equal((await san(app, ["pin", "nope"])).code, 2);
  const acts = app.running.ctx.db.prepare("SELECT via, action, detail FROM audit WHERE action LIKE 'pin.%' ORDER BY seq").all().map((x) => ({ ...x }));
  assert.deepEqual(acts.map((x) => x.action), ["pin.set", "pin.set", "pin.set", "pin.unlock", "pin.clear"]);
  assert.ok(acts.every((x) => x.via === "cli"));
  assert.deepEqual(JSON.parse(acts[3]!.detail as string), { fails: 5, locked: true });
});

test("PIN の API（A31〜A34）は普通のシェルからだけ: discord・hand・基盤の子・印・分からない要求元は 403、TCP には無い。CLI は印の在る所から 3", async () => {
  const s = await start([]);
  app = s.app;
  await app.pair();
  const calls: [string, string, unknown][] = [["GET", "/api/pin", undefined], ["POST", "/api/pin", { pin: PIN }], ["DELETE", "/api/pin", undefined], ["POST", "/api/pin/unlock", {}]];
  for (const [m, path, body] of calls) {
    const o = body === undefined ? {} : { body };
    const refusals: [PeerOrigin, string][] = [[DISCORD, "discord_forbidden"], [HAND, "hand_forbidden"], [TURN, "marked_origin"], [UNKNOWN, "origin_unknown"]];
    for (const [who, code] of refusals) {
      const r = await as(app, s.peer, who, m, path, o);
      assert.equal(r.status, 403, `${m} ${path} ${who.kind}`);
      assert.equal(r.json.error.code, code, `${m} ${path} ${who.kind}`);
    }
    const marked = await app.call(m, path, { via: "socket", headers: { "X-San-Turn": "t1" }, ...o });
    assert.equal(marked.status, 403);
    assert.equal(marked.json.error.code, "marked_origin");
    assert.equal((await app.call(m, path, o)).status, 404, `TCP ${m} ${path}`);
  }
  assert.equal((await pinState(app)).state, "unset", "どれも決めていない");
  for (const sub of ["set", "clear", "status", "unlock"]) {
    const r = await san(null, ["pin", sub], { env: { SAN_TURN: "t1" }, socketPath: "/nonexistent/san.sock", readSecret: typed(PIN, PIN) });
    assert.equal(r.code, 3, sub);
  }
  s.peer.current = TURN;
  assert.equal((await san(app, ["pin", "set"], { readSecret: typed(PIN, PIN) })).code, 3);
  s.peer.current = UNKNOWN;
  assert.equal((await san(app, ["pin", "status"])).code, 3);
  s.peer.current = OUTSIDE;
});

test("A18 の PIN: 無い・違い 403・他人は数えない・正しければ通り数は 0 に・カード 1 枚で 3 回・続けて 5 回で閉じ正しくても 403・再起動をまたぐ・unlock で開く。CLI の --danger と危険でない承認は今までどおり。台帳と audit に PIN が無い", async () => {
  const s = await start([chain(["git push", DANGER, DANGER, DANGER])]);
  app = s.app;
  assert.equal((await san(app, ["pin", "set"], { readSecret: typed(PIN, PIN) })).code, 0);
  const p = await app.project();
  await app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "消して" } });
  const seen = new Set<string>();
  const decide = (c: { id: string; proof: Record<string, string> }, body: Record<string, unknown>) =>
    as(app!, s.peer, DISCORD, "POST", `/api/approvals/${c.id}/decision`, { body: { ...c.proof, ...body } });

  // 危険でない承認: pin を付ければ 422、付けなければ 1 回の押下で通る
  const plain = await nextCard(app, s.peer, seen);
  assert.equal((await decide(plain, { behavior: "allow", pin: PIN })).status, 422);
  assert.equal((await decide(plain, { behavior: "allow" })).status, 200);

  // 1 枚目の危険: 無い → 403 pin_required（数えない）・違い → 403 pin_wrong・他人の正しい PIN → discord_mismatch（数えない）・正しい → 通り、数は 0
  const c1 = await nextCard(app, s.peer, seen);
  let r = await decide(c1, { behavior: "allow", confirm: true });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "pin_required");
  assert.equal((await pinState(app)).fails, 0);
  r = await decide(c1, { behavior: "allow", confirm: true, pin: WRONG });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "pin_wrong");
  assert.equal(r.json.error.message, "PIN が違う（このカードで残り 2 回・続けて違えて閉じるまで残り 4 回）");
  r = await decide(c1, { behavior: "allow", confirm: true, pin: PIN, actor_user_id: OTHER_ID });
  assert.equal(r.json.error.code, "discord_mismatch");
  assert.equal((await pinState(app)).fails, 1, "他人の押下は数えない");
  // CLI から pin は付けられない
  assert.equal((await app.call("POST", `/api/approvals/${c1.id}/decision`, { via: "socket", body: { behavior: "allow", confirm: true, pin: PIN } })).status, 422);
  r = await decide(c1, { behavior: "allow", confirm: true, pin: PIN });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "allowed");
  assert.equal(r.json.via, "discord");
  assert.equal((await pinState(app)).fails, 0, "成功で 0 に戻る");

  // 2 枚目: 3 回違えるとこのカードは閉じる（正しくても 403 pin_card_closed）。CLI の --danger は PIN なしで今までどおり
  const c2 = await nextCard(app, s.peer, seen);
  for (const left of [2, 1, 0]) {
    r = await decide(c2, { behavior: "allow", confirm: true, pin: WRONG });
    assert.equal(r.json.error.code, "pin_wrong");
    assert.ok(r.json.error.message.includes(`このカードで残り ${left} 回`), r.json.error.message);
  }
  r = await decide(c2, { behavior: "allow", confirm: true, pin: PIN });
  assert.equal(r.json.error.code, "pin_card_closed");
  assert.equal((await pinState(app)).fails, 3);
  const cli = await san(app, ["approve", c2.id, "--danger"]);
  assert.equal(cli.code, 0, cli.err.join("\n"));
  assert.equal(await status(app, c2.id), "allowed");

  // 3 枚目: 続けて 5 回目で閉じる（pin_wrong_locked）。閉じた後は正しくても 403 pin_locked
  const c3 = await nextCard(app, s.peer, seen);
  r = await decide(c3, { behavior: "allow", confirm: true, pin: WRONG });
  assert.equal(r.json.error.code, "pin_wrong");
  assert.ok(r.json.error.message.endsWith("閉じるまで残り 1 回）"), r.json.error.message);
  r = await decide(c3, { behavior: "allow", confirm: true, pin: WRONG });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "pin_wrong_locked");
  r = await decide(c3, { behavior: "allow", confirm: true, pin: PIN });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "pin_locked");
  assert.deepEqual({ ...(await pinState(app)) }, { ...(await pinState(app)), state: "locked", fails: 5 });
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.pin, "locked");
  assert.equal(await status(app, c3.id), "pending");
  // 断るは閉じていても通る
  assert.equal((await decide(c3, { behavior: "deny" })).status, 200);

  // 再起動をまたぐ（閉じたまま・数もそのまま）→ unlock で開き、正しい PIN で通る
  await app.running.close();
  const fake = new FakeRuntime({ turns: [chain([DANGER])] }, app.clock);
  second = await boot({
    env: app.env, clock: app.clock, port: 0, webDir: join(app.tmp.dir, "web"), peer: async () => s.peer.current,
    parts: { scopes: () => new FakeScopes(), doors: () => app!.doors, runtimes: () => [asClaude(fake)] },
  });
  const again = (await san(app, ["--json", "pin", "status"])).json;
  assert.equal(again.state, "locked");
  assert.equal(again.fails, 5);
  assert.equal((await san(app, ["pin", "unlock"])).code, 0);
  await san(app, ["send", (await san(app, ["--json", "session", "list"])).json[0].id, "もう一度"]);
  const c4 = await nextCard(app, s.peer, seen);
  r = await decide(c4, { behavior: "allow", confirm: true, pin: PIN });
  assert.equal(r.status, 200, r.text);

  // audit は成否と数だけ。台帳のファイル（-wal も）と audit のどこにも PIN の値が無い
  const audits = second.ctx.db.prepare("SELECT action, detail FROM audit").all() as { action: string; detail: string }[];
  assert.ok(audits.some((x) => x.action === "pin.lock"));
  assert.ok(audits.filter((x) => x.action === "approval.refuse_pin").length >= 7);
  for (const x of audits) for (const v of [PIN, WRONG]) assert.ok(!x.detail.includes(v), `${x.action} に PIN`);
  const dir = second.paths.dataDir;
  for (const f of readdirSync(dir)) {
    if (!f.startsWith("ledger.sqlite")) continue;
    const bytes = readFileSync(join(dir, f));
    for (const v of [PIN, WRONG]) assert.equal(bytes.indexOf(Buffer.from(v)), -1, `${f} に PIN`);
  }
});

test("知らせ（口を通さず A18 を直に叩いても Server が作る）: 違えるたび・閉じた時・違いの後に許した時。san inbox に出る。閉じた後・未設定の断りの audit は 1 分に 1 行。A3 の discord.pin は via=cli だけ", async () => {
  const s = await start([chain([DANGER, DANGER])]);
  app = s.app;
  assert.equal((await san(app, ["pin", "set"], { readSecret: typed(PIN, PIN) })).code, 0);
  const p = await app.project();
  await app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, title: "#50 の残り", text: "消して" } });
  const seen = new Set<string>();
  const decide = (c: { id: string; proof: Record<string, string> }, body: Record<string, unknown>) =>
    as(app!, s.peer, DISCORD, "POST", `/api/approvals/${c.id}/decision`, { body: { ...c.proof, ...body } });
  const pins = async (): Promise<{ body: string; session: { title: string } | null; approval?: unknown }[]> =>
    ((await app!.call("GET", "/api/inbox", { via: "socket" })).json.info as { kind: string; body: string; session: { title: string } | null }[]).filter((n) => n.kind === "pin");

  const c1 = await nextCard(app, s.peer, seen);
  assert.equal((await decide(c1, { behavior: "allow", confirm: true, pin: WRONG })).json.error.code, "pin_wrong");
  let n = await pins();
  assert.deepEqual(n.map((x) => [x.body, x.session?.title, x.approval]), [["PIN を違えた（残り 4 回で閉じる・このカードは残り 2 回）", "#50 の残り", undefined]]);
  assert.equal((await decide(c1, { behavior: "allow", confirm: true, pin: PIN })).status, 200);
  n = await pins();
  assert.equal(n.length, 2);
  assert.equal(n[1]!.body, "PIN で危険の印を許した（前回の成功から 1 回違えた）");
  const inbox = await san(app, ["inbox"]);
  assert.ok(inbox.out.filter((l) => l.startsWith("PIN #50 の残り")).length === 2, inbox.text);

  // 閉じた知らせ（続けて 4 回違えた後の 5 回目）
  const c2 = await nextCard(app, s.peer, seen);
  app.running.ctx.db.prepare("UPDATE servers SET pin_fails = 4").run();
  assert.equal((await decide(c2, { behavior: "allow", confirm: true, pin: WRONG })).json.error.code, "pin_wrong_locked");
  n = await pins();
  assert.equal(n.at(-1)!.body, "PIN を 5 回違えたので、Discord からの危険の許しを閉じた。CLI で開ける（san pin unlock）");
  assert.equal(n.length, 3, "閉じた時は違えたの知らせでなく閉じたの知らせ 1 つ");
  // 閉じた後の断りは知らせを作らず、audit は同じ承認・同じ理由で 1 分に 1 行
  const lockedRows = (): number => (app!.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE target = ? AND action = 'approval.refuse_pin' AND json_extract(detail, '$.reason') = 'pin_locked'").get(c2.id) as { n: number }).n;
  for (let i = 0; i < 3; i++) assert.equal((await decide(c2, { behavior: "allow", confirm: true, pin: PIN })).json.error.code, "pin_locked");
  assert.equal(lockedRows(), 1);
  fakeClockOf(app).advance(61_000);
  assert.equal((await decide(c2, { behavior: "allow", confirm: true, pin: PIN })).json.error.code, "pin_locked");
  assert.equal(lockedRows(), 2);
  assert.equal((await pins()).length, 3);
  // 未設定も同じ
  assert.equal((await san(app, ["pin", "clear"])).code, 0);
  for (let i = 0; i < 3; i++) assert.equal((await decide(c2, { behavior: "allow", confirm: true, pin: PIN })).json.error.code, "pin_unset");
  assert.equal((app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE target = ? AND action = 'approval.refuse_pin' AND json_extract(detail, '$.reason') = 'pin_unset'").get(c2.id) as { n: number }).n, 1);
  // 知らせにも PIN の値は無い
  for (const x of await pins()) for (const v of [PIN, WRONG]) assert.ok(!x.body.includes(v));

  // A3 の discord.pin: ソケットの普通のシェルだけ
  await app.pair();
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).json.discord.pin, "unset");
  assert.equal((await app.call("GET", "/api/status")).json.discord.pin, undefined, "TCP");
  for (const who of [DISCORD, HAND, UNKNOWN]) {
    const r = await as(app, s.peer, who, "GET", "/api/status");
    assert.equal(r.json?.discord?.pin, undefined, `${who.kind} ${r.status}`);   // 右腕は A3 自体が 403
  }
});

test("PIN の置き場（台帳）は判定で self と secret に当たる（読む・書く・sqlite3 で開く）", () => {
  const home = "/home/fake-owner";
  const dataDir = join(home, ".local", "share", "self-agent-next");
  const env = { home, dataDir, configDir: join(home, ".config", "self-agent-next"), socketDir: "/run/user/1000/self-agent-next", port: 8810 };
  const ledger = join(dataDir, "ledger.sqlite");
  const cases: [string, Record<string, unknown>][] = [
    ["Read", { file_path: ledger }],
    ["Write", { file_path: ledger, content: "x" }],
    ["Bash", { command: `sqlite3 ${ledger} 'UPDATE servers SET pin_fails = 0'` }],
    ["Bash", { command: `cat ${ledger}` }],
  ];
  for (const [tool, input] of cases) {
    const v = judge({ cwd: join(home, "workspace", "x"), policy: {}, tool, input }, env);
    assert.ok(v.ask, `${tool} ${JSON.stringify(input)}`);
    assert.ok(v.kinds.includes("self") || v.kinds.includes("secret"), `${tool}: ${v.kinds.join(",")}`);
  }
});
