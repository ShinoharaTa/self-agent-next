// 最小の Gateway（src/discord/gateway.ts）を偽の Discord で: identify・resume・identify し直し・op 7・op 9・ack 切れ・close の番号・待ち。
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Gateway, backoffMs, type GatewayEnd } from "../../src/discord/gateway.ts";
import { Rest } from "../../src/discord/rest.ts";
import { INTENTS, type Dispatch } from "../../src/discord/types.ts";
import { FakeDiscord, until, type FakeConn } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";

let fake: FakeDiscord;
let gw: Gateway | null;
let events: Dispatch[];
let logs: string[];

beforeEach(async () => {
  fake = await FakeDiscord.start();
  gw = null;
  events = [];
  logs = [];
});

afterEach(async () => {
  gw?.stop();
  await fake.close();
});

function startGateway(o: { backoffBaseMs?: number } = {}): Gateway {
  const rest = new Rest({ token: TOKEN, base: fake.apiBase, log: (l) => logs.push(l) });
  gw = new Gateway({
    token: TOKEN,
    gatewayUrl: async () => (await rest.gatewayBot()).url,
    onDispatch: (ev) => events.push(ev),
    log: (l) => logs.push(l),
    random: () => 0.5,
    backoffBaseMs: o.backoffBaseMs ?? 20,
    invalidSessionWaitMs: () => 10,
  });
  gw.start();
  return gw;
}

const names = (): string[] => events.map((e) => e.t);
const ops = (c: FakeConn): number[] => c.received.map((p) => p.op);

test("identify: /gateway/bot の URL に繋ぎ、設計の intents で identify し、READY と事象を呼び戻しへ", async () => {
  startGateway();
  const c = await fake.gw.conn(0);
  assert.equal(c.path, "/gateway");
  const id = await fake.gw.received(c, 2);
  assert.equal(id.d.token, TOKEN);
  assert.equal(id.d.intents, INTENTS);
  assert.equal(INTENTS, (1 << 0) | (1 << 9) | (1 << 15));   // GUILDS・GUILD_MESSAGES・MESSAGE_CONTENT
  await until(() => names().includes("READY"), "READY");
  c.dispatch("MESSAGE_CREATE", { id: "5", channel_id: "20", content: "やあ", author: { id: "2", username: "owner" } });
  await until(() => names().includes("MESSAGE_CREATE"), "MESSAGE_CREATE");
  const m = events.find((e) => e.t === "MESSAGE_CREATE")!;
  assert.equal((m.d as { content: string }).content, "やあ");
  // REST の /gateway/bot は Bot のトークンで
  const req = fake.rest.requests.find((r) => r.path === "/api/v10/gateway/bot")!;
  assert.equal(req.headers.authorization, `Bot ${TOKEN}`);
  assert.ok(logs.every((l) => !l.includes(TOKEN)));
});

test("resume: op 7 で切り、resume_gateway_url に session_id と最後の seq で resume して RESUMED", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  c0.dispatch("GUILD_CREATE", { id: "10", name: "home" });   // seq 2
  await until(() => names().includes("GUILD_CREATE"), "GUILD_CREATE");
  c0.send({ op: 7, d: null });
  const c1 = await fake.gw.conn(1);
  assert.equal(c1.path, "/resume");
  const r = await fake.gw.received(c1, 6);
  assert.deepEqual(r.d, { token: TOKEN, session_id: "fake-session-1", seq: 2 });
  assert.ok(!ops(c1).includes(2), "identify を送らない");
  await until(() => names().includes("RESUMED"), "RESUMED");
  // 口は 1000・1001 以外で閉じる（session を残す）
  await until(() => c0.clientCloseCode !== null, "口の close");
  assert.ok(c0.clientCloseCode !== 1000 && c0.clientCloseCode !== 1001);
  // resume の後も seq が続く
  c1.dispatch("MESSAGE_CREATE", { id: "6", channel_id: "20", content: "x", author: { id: "2", username: "o" } });
  await until(() => names().filter((n) => n === "MESSAGE_CREATE").length === 1, "resume の後の事象");
});

test("resume: Discord が 4000 で閉じたら resume する", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  c0.close(4000, "unknown");
  const c1 = await fake.gw.conn(1);
  await fake.gw.received(c1, 6);
  await until(() => names().includes("RESUMED"), "RESUMED");
});

test("identify し直し: resume が op 9（d:false）で断られたら、新しい接続で identify する", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  fake.gw.resumeOk = false;
  c0.send({ op: 7, d: null });
  const c1 = await fake.gw.conn(1);
  await fake.gw.received(c1, 6);
  const c2 = await fake.gw.conn(2);
  assert.equal(c2.path, "/gateway", "resume の URL でなく /gateway/bot の URL へ");
  const id = await fake.gw.received(c2, 2);
  assert.equal(id.d.token, TOKEN);
  await until(() => names().filter((n) => n === "READY").length === 2, "2 回目の READY");
  assert.equal(gw!.sessionId, "fake-session-2");
});

test("op 9（d:true）は resume、4007・4009 は identify し直し", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  c0.send({ op: 9, d: true });
  const c1 = await fake.gw.conn(1);
  await fake.gw.received(c1, 6);
  await until(() => names().includes("RESUMED"), "RESUMED");
  c1.close(4009, "timed out");
  const c2 = await fake.gw.conn(2);
  await fake.gw.received(c2, 2);
  await until(() => names().filter((n) => n === "READY").length === 2, "READY（4009 の後）");
  c2.close(4007, "invalid seq");
  const c3 = await fake.gw.conn(3);
  await fake.gw.received(c3, 2);
  assert.ok(!ops(c3).includes(6));
});

test("heartbeat: 最初は jitter の後、ack が来ないまま次の番が来たら切って resume する", async () => {
  fake.gw.heartbeatInterval = 60;
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  await until(() => ops(c0).filter((o) => o === 1).length >= 2, "heartbeat 2 回");
  const hb = c0.received.find((p) => p.op === 1)!;
  assert.equal(typeof hb.d, "number", "最後の seq を載せる");
  fake.gw.ack = false;
  const c1 = await fake.gw.conn(1, 3000);
  assert.ok(logs.some((l) => l.includes("ack")));
  fake.gw.ack = true;
  await fake.gw.received(c1, 6);
  await until(() => names().includes("RESUMED"), "RESUMED");
  assert.notEqual(c0.clientCloseCode, 1000);
});

test("Discord から op 1 を頼まれたら、すぐ heartbeat を返す", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  const before = ops(c0).filter((o) => o === 1).length;
  c0.send({ op: 1, d: null });
  await until(() => ops(c0).filter((o) => o === 1).length > before, "heartbeat");
});

for (const code of [4004, 4010, 4011, 4012, 4013, 4014]) {
  test(`やり直せない close ${code}: 繋ぎ直さず止まり、誤りにトークンが無い`, async () => {
    const g = startGateway();
    const c0 = await fake.gw.conn(0);
    await until(() => names().includes("READY"), "READY");
    c0.close(code, `closing with ${TOKEN}`);
    const end: GatewayEnd = await g.ended;
    assert.equal(end.kind, "fatal");
    assert.equal(end.kind === "fatal" && end.code, code);
    assert.ok(end.kind === "fatal" && !end.message.includes(TOKEN));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(fake.gw.conns.length, 1, "繋ぎ直さない");
  });
}

test("繋げない時は指数の待ちで繋ぎ直し、READY で待ちが戻る", async () => {
  fake.gw.refuse = 3;
  startGateway({ backoffBaseMs: 40 });
  await fake.gw.conn(0, 5000);
  await until(() => names().includes("READY"), "READY");
  const t = fake.gw.refusedAt;
  assert.equal(t.length, 3);
  // 40・80 ms の待ち（ゆとりを見て、後の間が前より長い）
  assert.ok(t[2]! - t[1]! > t[1]! - t[0]!, `待ちが延びる: ${t.map((x) => x - t[0]!).join(",")}`);
  assert.equal(backoffMs(0), 1000);
  assert.equal(backoffMs(3), 8000);
  assert.equal(backoffMs(10), 60_000, "上限 60 秒");
});

test("stop: 1000 で閉じ、繋ぎ直さない", async () => {
  const g = startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  g.stop();
  assert.deepEqual(await g.ended, { kind: "stopped" });
  await until(() => c0.clientCloseCode !== null, "close");
  assert.equal(c0.clientCloseCode, 1000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.gw.conns.length, 1);
});
