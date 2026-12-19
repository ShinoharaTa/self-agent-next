// 最小の Gateway（src/discord/gateway.ts）を偽の Discord で: identify・resume・identify し直し・op 7・op 9・ack 切れ・close の番号・待ち。
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { BACKOFF_MAX_MS, Gateway, IDENTIFY_INTERVAL_MS, RESUME_BROKEN_MAX, START_LIMIT_FLOOR, backoffMs, type GatewayEnd, type GatewayOptions } from "../../src/discord/gateway.ts";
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

function startGateway(o: Partial<GatewayOptions> = {}): Gateway {
  const rest = new Rest({ token: TOKEN, base: fake.apiBase, log: (l) => logs.push(l) });
  gw = new Gateway({
    token: TOKEN,
    gatewayBot: () => rest.gatewayBot(),
    onDispatch: (ev) => events.push(ev),
    log: (l) => logs.push(l),
    random: () => 0.5,
    backoffBaseMs: 20,
    invalidSessionWaitMs: () => 10,
    identifyIntervalMs: 0,
    minHeartbeatMs: 10,
    ...o,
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
  assert.equal(INTENTS, (1 << 0) | (1 << 9) | (1 << 15));   // GUILDS・GUILD_MESSAGES・特権の MESSAGE_CONTENT（D9a。オーナーの発言を右腕に渡す）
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
  assert.equal(backoffMs(9), 300_000, "上限 5 分");
  assert.equal(BACKOFF_MAX_MS, 300_000);
  assert.ok(86_400_000 / BACKOFF_MAX_MS < 1000, "READY の前に切れ続けても 1 日の identify が 1000 を超えない");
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

test("identify の嵐: identify に op 9 が続くと、繋ぎ直しの待ちが延びる（op 9 も数える）", async () => {
  fake.gw.identifyInvalid = true;
  startGateway({ backoffBaseMs: 40 });
  await fake.gw.conn(4, 5000);
  const gaps = fake.gw.conns.slice(0, 5).map((c, i, a) => (i === 0 ? 0 : c.at - a[i - 1]!.at)).slice(1);
  // 待ちは 10（Discord の勧め）・40・80・160 ms
  assert.ok(gaps[3]! >= 150 && gaps[3]! > gaps[2]! && gaps[2]! > gaps[1]!, `間: ${gaps.join(",")}`);
});

test("identify の嵐: identify の間は最低の間を空ける（既定 5 秒）", async () => {
  assert.equal(IDENTIFY_INTERVAL_MS, 5000);
  fake.gw.identifyInvalid = true;
  const times: number[] = [];
  startGateway({ identifyIntervalMs: 300, backoffBaseMs: 1 });
  const seen = (): number => fake.gw.conns.reduce((n, c) => n + c.received.filter((p) => p.op === 2).length, 0);
  let last = 0;
  await until(() => {
    const n = seen();
    if (n > last) { times.push(Date.now()); last = n; }
    return n >= 3;
  }, "identify 3 回", 5000);
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 280, `間 ${times[i]! - times[i - 1]!}ms`);
});

test("session_start_limit の残りが少なければ reset_after まで待ち、ログに 1 行", async () => {
  assert.equal(START_LIMIT_FLOOR, 50);
  fake.rest.startLimit = { total: 1000, remaining: 3, reset_after: 400, max_concurrency: 1 };
  const t0 = Date.now();
  startGateway();
  await until(() => names().includes("READY"), "READY", 5000);
  assert.ok(Date.now() - t0 >= 380, `待った: ${Date.now() - t0}ms`);
  assert.equal(logs.filter((l) => l.includes("identify の残り")).length, 1);
});

test("hello が来なければ時間切れで切って繋ぎ直す", async () => {
  fake.gw.hello = false;
  startGateway({ helloTimeoutMs: 100 });
  const c0 = await fake.gw.conn(0);
  fake.gw.hello = true;
  await fake.gw.conn(1, 3000);
  assert.ok(!c0.open || c0.clientCloseCode !== null);
  assert.ok(logs.some((l) => l.includes("hello が来ない")));
  await until(() => names().includes("READY"), "READY");
});

test("heartbeat_interval が下限より短いと切って繋ぎ直す", async () => {
  fake.gw.heartbeatInterval = 5;
  startGateway({ minHeartbeatMs: 50 });
  const c0 = await fake.gw.conn(0);
  await until(() => logs.some((l) => l.includes("heartbeat_interval")), "ログ");
  assert.ok(!c0.received.some((p) => p.op === 2), "identify しない");
  fake.gw.heartbeatInterval = 1000;
  await until(() => names().includes("READY"), "READY", 5000);
});

test("resume の URL に 1 回繋げないだけなら、session を捨てずに resume し直す", async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  fake.gw.refuse = 1;
  c0.send({ op: 7, d: null });
  const c1 = await fake.gw.conn(1, 5000);
  assert.equal(c1.path, "/resume");
  await fake.gw.received(c1, 6);
  await until(() => names().includes("RESUMED"), "RESUMED");
  assert.ok(!c1.received.some((p) => p.op === 2), "identify しない");
});

test(`resume の URL に ${RESUME_BROKEN_MAX} 回続けて繋げなければ /gateway/bot へ戻って identify する`, async () => {
  startGateway();
  const c0 = await fake.gw.conn(0);
  await until(() => names().includes("READY"), "READY");
  fake.gw.refuse = RESUME_BROKEN_MAX;
  c0.send({ op: 7, d: null });
  const c1 = await fake.gw.conn(1, 5000);
  assert.equal(c1.path, "/gateway");
  await fake.gw.received(c1, 2);
  assert.equal(fake.gw.refusedAt.length, RESUME_BROKEN_MAX);
  assert.ok(logs.some((l) => l.includes(`${RESUME_BROKEN_MAX} 回続けて繋げない`)));
});

test("許していない Gateway の URL なら繋がずに止まる", async () => {
  const g = startGateway({ allowUrl: () => false });
  const end = await g.ended;
  assert.equal(end.kind, "fatal");
  assert.equal(fake.gw.conns.length, 0);
});

test("許していない resume_gateway_url が READY で来たら止まる", async () => {
  const g = startGateway({ allowUrl: (u) => u.endsWith("/gateway") });
  const end = await g.ended;
  assert.equal(end.kind, "fatal");
  assert.equal(fake.gw.conns.length, 1);
});
