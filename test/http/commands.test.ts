// /san の直の道の Server の側（D11。docs/design/discord.md §2「右腕を通さない道」・§3.4・m1-core §4）: via=discord の A10・A13・A14 は押した人
// （= 設定の owner）と interaction の id が要る（1 つの interaction で 1 回）。A40（全文。口だけ・秘密のターンは出さない）。A3 の pin は印の在る要求に出さない。
// pin_card_closed の audit は間引く。id は明らかな偽物
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { checkPin, setPin } from "../../src/core/pin.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { startApp, until, type App, type CallOpts } from "./app.ts";

const OWNER_ID = "90001";
const OTHER_ID = "90002";
const DISCORD: PeerOrigin = { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
const OUTSIDE: PeerOrigin = { kind: "outside" };

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const reply = (text: string): FakeStep[] => [{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "text", text } }, DONE];

async function start(turns: FakeStep[][]) {
  const peer = { current: OUTSIDE };
  const a = await startApp({ turns }, { boot: { peer: async () => peer.current }, config: { discord: { owner_user_id: OWNER_ID, guild_id: "90004" } } });
  a.running.ctx.db.prepare("UPDATE servers SET discord_enabled = 1").run();
  const port = (method: string, path: string, o: CallOpts = {}) => {
    peer.current = DISCORD;
    return a.call(method, path, { via: "socket", ...o }).finally(() => { peer.current = OUTSIDE; });
  };
  return { a, port };
}
let iid = 880000;
const proof = (actor = OWNER_ID) => ({ actor_user_id: actor, interaction_id: String(++iid) });

test("A10・A13・A14 の via=discord: 押した人が owner・interaction の id が要る。同じ interaction は 2 回動かない。頼んだ人は Discord・本文は原文のまま", async () => {
  const { a, port } = await start([reply("はい"), reply("続きです")]);
  app = a;
  const p = await a.project("proj");
  const no = await port("POST", "/api/sessions", { body: { project_id: p.id, text: "直して" } });
  assert.equal(no.status, 403);
  assert.equal(no.json.error.code, "discord_mismatch");
  const other = await port("POST", "/api/sessions", { body: { project_id: p.id, text: "直して", ...proof(OTHER_ID) } });
  assert.equal(other.json.error.code, "discord_mismatch");
  const badId = await port("POST", "/api/sessions", { body: { project_id: p.id, text: "直して", actor_user_id: OWNER_ID, interaction_id: "x" } });
  assert.equal(badId.json.error.code, "discord_mismatch");
  const pr = proof();
  const ok = await port("POST", "/api/sessions", { body: { project_id: p.id, text: "直して", ...pr } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.turn.via, "discord");
  assert.equal(ok.json.turn.origin, "owner");
  const sid = ok.json.session.id as string;
  assert.equal((await port("POST", "/api/sessions", { body: { project_id: p.id, text: "もう一度", ...pr } })).json.error.code, "interaction_used");
  // CLI は今までどおり（鍵は要らないし、付けると 422）
  assert.equal((await a.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "x", ...proof() } })).status, 422);
  await until(async () => (await a.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "idle", "終わり");
  assert.equal((await port("POST", `/api/sessions/${sid}/messages`, { body: { text: "続けて" } })).json.error.code, "discord_mismatch");
  const sent = await port("POST", `/api/sessions/${sid}/messages`, { body: { text: "続けて", ...proof() } });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(a.fake.specs.at(-1)!.prompt.endsWith("\n続けて"), true, "本文はオーナーの原文のまま");
  await until(async () => (await a.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "idle", "終わり 2");
  assert.equal((await port("POST", `/api/sessions/${sid}/stop`, { body: {} })).json.error.code, "discord_mismatch");
  assert.equal((await port("POST", `/api/sessions/${sid}/stop`, { body: proof(OTHER_ID) })).json.error.code, "discord_mismatch");
  assert.equal((await port("POST", `/api/sessions/${sid}/stop`, { body: proof() })).status, 409, "止める物が無い（照合は通った）");
  // 長すぎる文（6000 字を超える）は 422（照合の後・interaction を使う前）
  assert.equal((await port("POST", `/api/sessions/${sid}/messages`, { body: { text: "あ".repeat(6001), ...proof() } })).status, 422);
  assert.equal((await port("POST", `/api/sessions/${sid}/messages`, { body: { text: "あ".repeat(6001), ...proof(OTHER_ID) } })).json.error.code, "discord_mismatch");
  const done = (a.running.ctx.db.prepare("SELECT target, detail FROM audit WHERE action = 'discord.command' ORDER BY rowid").all() as { target: string; detail: string }[])
    .map((x) => [x.target, JSON.parse(x.detail).session_id]);
  assert.deepEqual(done, [["new", sid], ["send", sid]], "動かしたセッションの id を残す（stop は 409 で動かしていない）");
  const acts = a.running.ctx.db.prepare("SELECT action, detail FROM audit WHERE action LIKE 'discord.command%'").all() as { action: string; detail: string }[];
  assert.ok(acts.filter((x) => x.action === "discord.command_refuse").length >= 6);
  for (const x of acts) assert.ok(!x.detail.includes(OTHER_ID) && !x.detail.includes(pr.interaction_id), "id はハッシュの頭だけ");
});

test("A40（/san full）: 口だけ。終わったターンの返事の全文。秘密を読んだかもしれないターンは本文を返さない。終わっていないターンは 409", async () => {
  const long = "あ".repeat(5000);
  const { a, port } = await start([reply(long), [{ emit: { type: "started", conversationId: "c1" } }, { hang: true }]]);
  app = a;
  const p = await a.project("proj");
  const sid = (await a.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "書いて" } })).json.session.id as string;
  await until(async () => (await a.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "idle", "終わり");
  assert.equal((await a.call("GET", `/api/sessions/${sid}/full`, { via: "socket" })).json.error.code, "discord_only");
  const full = await port("GET", `/api/sessions/${sid}/full`);
  assert.equal(full.status, 200, full.text);
  assert.equal(full.json.text, long);
  assert.equal(full.json.chars, 5000);
  // 秘密の型を許したターン
  const turnId = full.json.turn_id as string;
  const ctx = a.running.ctx;
  ctx.db.prepare(
    `INSERT INTO approvals (id, server_id, session_id, turn_id, request_id, kind, tool, input, summary, rule, kinds, danger, status, expires_at, created_at)
     VALUES ('a1', ?, ?, ?, 'r1', 'permission', 'Read', '{}', 'Read', 'secret', '["secret"]', 0, 'allowed', 1, 1)`,
  ).run(ctx.serverId, sid, turnId);
  const withheld = await port("GET", `/api/sessions/${sid}/full?turn=${turnId}`);
  assert.deepEqual(withheld.json, { turn_id: turnId, status: "done", withheld: "secret" });
  assert.ok(!withheld.text.includes("あああ"));
  assert.equal((await port("GET", `/api/sessions/${sid}/full?turn=tnope`)).status, 404);
  // 動いているターン
  await a.call("POST", `/api/sessions/${sid}/messages`, { via: "socket", body: { text: "次" } });
  await until(async () => (await a.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "running", "動いている");
  assert.equal((await port("GET", `/api/sessions/${sid}/full`)).json.error.code, "turn_active");
});

test("A3 の pin は、印（SAN_TURN）の付いた要求に出さない。pin_card_closed の audit は同じ承認で 1 分に 1 行", async () => {
  const ask: FakeStep[] = [
    { emit: { type: "started", conversationId: "c1" } },
    { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push --force origin main" } } },
    { waitAnswer: "r1", allow: [DONE], deny: [DONE] },
  ];
  const { a } = await start([ask]);
  app = a;
  const plain = await a.call("GET", "/api/status", { via: "socket" });
  assert.equal(plain.json.discord.pin, "unset");
  const marked = await a.call("GET", "/api/status", { via: "socket", headers: { "X-San-Turn": "t1" } });
  assert.equal(marked.status, 200);
  assert.equal(marked.json.discord.pin, undefined, "印の在る要求には出さない");
  const ctx = a.running.ctx;
  setPin(ctx, "test-pin-qwxz", { via: "cli" });
  const p = await a.project("proj");
  await a.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "強制 push" } });
  let id = "";
  await until(async () => {
    const w = (await a.call("GET", "/api/inbox", { via: "socket" })).json.waiting as { approval?: { id: string } }[];
    id = w.find((n) => n.approval)?.approval?.id ?? "";
    return id !== "";
  }, "承認待ち");
  ctx.db.prepare("UPDATE approvals SET pin_fails = 3 WHERE id = ?").run(id);
  for (let i = 0; i < 4; i++) assert.equal(ctx.tx(() => checkPin(ctx, id, "test-pin-qwxz", { via: "discord" }))?.code, "pin_card_closed");
  const n = (ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'approval.refuse_pin' AND target = ?").get(id) as { n: number }).n;
  assert.equal(n, 1, "間引く");
});
