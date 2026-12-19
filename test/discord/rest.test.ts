// 最小の REST（src/discord/rest.ts）を偽の Discord で: 道・bucket の待ち・429（global も）・5xx・伏せ・webhook の実行・interaction の応答。
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { MASK, redact } from "../../src/discord/redact.ts";
import { DiscordHttpError, MAX_WAIT_MS, Rest, routeOf, seconds } from "../../src/discord/rest.ts";
import { CallbackType, MessageFlag } from "../../src/discord/types.ts";
import { FakeDiscord, type RestRecord } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";

let fake: FakeDiscord;
let logs: string[];

beforeEach(async () => {
  fake = await FakeDiscord.start();
  logs = [];
});

afterEach(async () => {
  await fake.close();
});

function rest(o: { retryBaseMs?: number } = {}): Rest {
  return new Rest({ token: TOKEN, base: fake.apiBase, log: (l) => logs.push(l), retryBaseMs: o.retryBaseMs ?? 20 });
}

const isMsg = (ch: string) => (r: RestRecord): boolean => r.method === "POST" && r.path === `/api/v10/channels/${ch}/messages`;
const sent = (ch: string): RestRecord[] => fake.rest.requests.filter(isMsg(ch));

test("道: 投稿・編集・スレッド・channel・webhook の作成。Bot のトークンと UA を付ける", async () => {
  const r = rest();
  const m = await r.createMessage("20", { content: "a", allowed_mentions: { parse: [] }, flags: MessageFlag.SuppressNotifications });
  assert.equal(m.content, "a");
  await r.editMessage("20", m.id, { content: "b" });
  const th = await r.startThread("20", { name: "#50 の残り", type: 11 });
  const ch = await r.createChannel("10", { name: "proj", type: 0, parent_id: "30" });
  const wh = await r.createWebhook(ch.id, { name: "Claude" });
  assert.ok(th.id && ch.id && wh.token);
  const paths = fake.rest.requests.map((x) => `${x.method} ${x.path.replace("/api/v10", "")}`);
  assert.deepEqual(paths, [
    "POST /channels/20/messages", `PATCH /channels/20/messages/${m.id}`, "POST /channels/20/threads", "POST /guilds/10/channels", `POST /channels/${ch.id}/webhooks`,
  ]);
  for (const x of fake.rest.requests) {
    assert.equal(x.headers.authorization, `Bot ${TOKEN}`);
    assert.match(String(x.headers["user-agent"]), /^DiscordBot \(https:\/\/[^,]+, [\w.]+\)$/);
  }
  assert.deepEqual(fake.rest.requests[0]!.body, { content: "a", allowed_mentions: { parse: [] }, flags: 4096 });
});

test("webhook の実行: thread_id と wait を付け、Bot のトークンを付けない。wait=false は 204", async () => {
  const r = rest();
  const m = await r.executeWebhook("40", "fake-webhook-secret", { content: "開始", username: "Claude · test" }, { threadId: "50" });
  assert.equal(m!.channel_id, "50");
  const res = await r.executeWebhook("40", "fake-webhook-secret", { content: "x" }, { wait: false });
  assert.equal(res, undefined);
  const [a, b] = fake.rest.requests;
  assert.equal(a!.path, "/api/v10/webhooks/40/fake-webhook-secret");
  assert.equal(a!.query.get("thread_id"), "50");
  assert.equal(a!.query.get("wait"), "true");
  assert.equal(a!.headers.authorization, undefined);
  assert.equal(b!.query.get("wait"), "false");
  assert.equal(b!.query.has("thread_id"), false);
});

test("interaction: type 6 の応答と followup。Bot のトークンを付けない", async () => {
  const r = rest();
  await r.interactionCallback("60", "fake-interaction-secret", { type: CallbackType.DeferredUpdateMessage });
  await r.followup("70", "fake-interaction-secret", { content: "もう決まっています", flags: MessageFlag.Ephemeral });
  const [a, b] = fake.rest.requests;
  assert.equal(a!.path, "/api/v10/interactions/60/fake-interaction-secret/callback");
  assert.deepEqual(a!.body, { type: 6 });
  assert.equal(b!.path, "/api/v10/webhooks/70/fake-interaction-secret");
  assert.equal(b!.query.get("wait"), "true");
  for (const x of [a!, b!]) assert.equal(x.headers.authorization, undefined);
});

test("bucket: 残り 0 なら Reset-After まで待つ。別の bucket は待たない", async () => {
  fake.rest.on(isMsg("20"), { status: 200, body: { id: "1", channel_id: "20", content: "" }, headers: { "X-RateLimit-Bucket": "b1", "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "0.3", "X-RateLimit-Limit": "5" } });
  const r = rest();
  await r.createMessage("20", { content: "1" });
  const t0 = Date.now();
  const other = r.createMessage("21", { content: "other" }).then(() => Date.now() - t0);
  const same = r.createMessage("20", { content: "2" }).then(() => Date.now() - t0);
  const [otherMs, sameMs] = await Promise.all([other, same]);
  assert.ok(sameMs >= 250, `同じ bucket は待つ: ${sameMs}ms`);
  assert.ok(otherMs < 200, `別の channel は待たない: ${otherMs}ms`);
  assert.equal(sent("20").length, 2);
});

test("bucket: 同じ経路は順に送る（先に頼んだ物が先）", async () => {
  const r = rest();
  await Promise.all([1, 2, 3, 4].map((n) => r.createMessage("20", { content: String(n) })));
  assert.deepEqual(sent("20").map((x) => x.body.content), ["1", "2", "3", "4"]);
});

test("429: retry_after だけ待って送り直す", async () => {
  fake.rest.on(isMsg("20"), { status: 429, body: { message: "You are being rate limited.", retry_after: 0.25, global: false }, headers: { "X-RateLimit-Scope": "user" } });
  const r = rest();
  const t0 = Date.now();
  const m = await r.createMessage("20", { content: "x" });
  const ms = Date.now() - t0;
  assert.equal(m.content, "x");
  assert.ok(ms >= 240, `待った: ${ms}ms`);
  assert.equal(sent("20").length, 2);
  assert.ok(logs.some((l) => l.includes("429")));
});

test("429 global: ほかの経路も待たせる", async () => {
  fake.rest.on(isMsg("20"), { status: 429, body: { message: "global", retry_after: 0.3, global: true }, headers: { "X-RateLimit-Global": "true" } });
  const r = rest();
  const t0 = Date.now();
  const first = r.createMessage("20", { content: "x" });
  // 429 を受けた後にほかの経路を頼む
  await new Promise((res) => setTimeout(res, 80));
  const other = await r.createChannel("10", { name: "proj" }).then(() => Date.now() - t0);
  await first;
  assert.ok(other >= 280, `global の間はほかの経路も待つ: ${other}ms`);
});

test("429 が続けば諦める", async () => {
  fake.rest.on(isMsg("20"), { status: 429, body: { retry_after: 0.01, global: false } }, 100);
  await assert.rejects(rest().createMessage("20", { content: "x" }), (e: unknown) => e instanceof DiscordHttpError && e.status === 429);
  assert.equal(sent("20").length, 6, "最初 + 5 回");
});

const isEdit = (ch: string) => (r: RestRecord): boolean => r.method === "PATCH" && r.path.startsWith(`/api/v10/channels/${ch}/messages/`);

test("5xx: 冪等な物（PATCH・GET）は待ちを延ばして送り直し、通れば返す。続けば上限で諦める", async () => {
  fake.rest.on(isEdit("20"), { status: 502 }, 2);
  const r = rest();
  const m = await r.editMessage("20", "99", { content: "x" });
  assert.equal(m.content, "x");
  assert.equal(fake.rest.requests.filter(isEdit("20")).length, 3);
  fake.rest.on(isEdit("21"), { status: 500, body: { message: "boom" } }, 100);
  await assert.rejects(r.editMessage("21", "99", { content: "y" }), (e: unknown) => e instanceof DiscordHttpError && e.status === 500 && /:id/.test(e.message));
  assert.equal(fake.rest.requests.filter(isEdit("21")).length, 4, "最初 + 3 回");
  fake.rest.on((x) => x.path.endsWith("/gateway/bot"), { status: 503 }, 1);
  assert.ok((await r.gatewayBot()).url);
});

test("5xx: POST は送り直さず誤りで返す（投稿が 2 つにならない）", async () => {
  fake.rest.on(isMsg("20"), { status: 502 }, 1);
  await assert.rejects(rest().createMessage("20", { content: "x" }), (e: unknown) => e instanceof DiscordHttpError && e.status === 502);
  assert.equal(sent("20").length, 1);
  fake.rest.on((x) => x.path.startsWith("/api/v10/webhooks/"), { status: 500 }, 1);
  await assert.rejects(rest().executeWebhook("40", "fake-webhook-secret", { content: "x" }), (e: unknown) => e instanceof DiscordHttpError && e.status === 500);
  assert.equal(fake.rest.requests.filter((x) => x.path.startsWith("/api/v10/webhooks/")).length, 1);
});

test("待ちの秒: 読めない・負・無限は既定 1 秒", () => {
  assert.equal(seconds("0.25"), 0.25);
  assert.equal(seconds(2), 2);
  for (const v of ["abc", "", null, undefined, -1, Infinity, NaN, "Infinity"]) assert.equal(seconds(v), 1, String(v));
});

test("429: retry_after が読めなければ 1 秒待って送り直す。global でも壊れない", async () => {
  fake.rest.on(isMsg("20"), { status: 429, body: { message: "x", retry_after: "soon", global: true } });
  const r = rest();
  const t0 = Date.now();
  await r.createMessage("20", { content: "x" });
  const other = await r.createChannel("10", { name: "p" }).then(() => Date.now() - t0);
  assert.ok(Date.now() - t0 >= 950 && Date.now() - t0 < 3000, `待った: ${Date.now() - t0}ms`);
  assert.ok(other < 3000);
});

test("Reset-After が読めなくても待ち続けない", async () => {
  fake.rest.on(isMsg("20"), { status: 200, body: { id: "1", channel_id: "20", content: "" }, headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "never" } });
  const r = rest();
  await r.createMessage("20", { content: "1" });
  const t0 = Date.now();
  await r.createMessage("20", { content: "2" });
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
});

test("429: 60 秒を超える待ちは待たずに誤りで返し、待ちの秒を持たせる", async () => {
  assert.equal(MAX_WAIT_MS, 60_000);
  fake.rest.on(isMsg("20"), { status: 429, body: { message: "x", retry_after: 120, global: false } });
  const t0 = Date.now();
  await assert.rejects(rest().createMessage("20", { content: "x" }), (e: unknown) => e instanceof DiscordHttpError && e.status === 429 && e.retryAfterMs === 120_000 && /120 秒/.test(e.message));
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(sent("20").length, 1);
});

test("4xx: 誤りの文に id・トークン・webhook の token を出さない", async () => {
  fake.rest.on(() => true, { status: 403, body: { code: 50013, message: `Missing Permissions ${TOKEN}` } }, 2);
  const r = rest();
  await assert.rejects(r.createMessage("20", { content: "x" }), (e: unknown) => {
    assert.ok(e instanceof DiscordHttpError);
    assert.equal(e.code, 50013);
    assert.equal(e.route, "POST /channels/:id/messages");
    assert.ok(!e.message.includes(TOKEN));
    assert.ok(!e.message.includes("/20/"));
    return true;
  });
  await assert.rejects(r.executeWebhook("40", "fake-webhook-secret", { content: "x" }), (e: unknown) => {
    assert.ok(e instanceof DiscordHttpError);
    assert.ok(!e.message.includes("fake-webhook-secret"));
    assert.ok(!e.message.includes("/40/"));
    return true;
  });
  for (const l of logs) assert.ok(!l.includes(TOKEN) && !l.includes("fake-webhook-secret"));
});

test("routeOf: 主な引数は bucket の鍵に残し、見せる形は全部伏せる", () => {
  assert.deepEqual(routeOf("PATCH", "/channels/20/messages/99"), { key: "PATCH /channels/20/messages/:id", shown: "PATCH /channels/:id/messages/:id" });
  assert.deepEqual(routeOf("POST", "/webhooks/40/abc-def"), { key: "POST /webhooks/40/abc-def", shown: "POST /webhooks/:id/:id" });
  assert.deepEqual(routeOf("POST", "/interactions/60/tok/callback"), { key: "POST /interactions/60/tok/callback", shown: "POST /interactions/:id/:id/callback" });
});

test("redact: トークン・webhook の URL・interaction の token・Authorization を伏せる", () => {
  const url = "http://127.0.0.1:1/api/v10/webhooks/40/fake-webhook-secret?wait=true";
  const s = redact(`fetch ${url} failed; Authorization: Bot ${TOKEN}; /interactions/60/fake-interaction-secret/callback; raw ${TOKEN}`, [TOKEN]);
  for (const bad of [TOKEN, "fake-webhook-secret", "fake-interaction-secret", "/40/", "/60/"]) assert.ok(!s.includes(bad), `${bad} が残る: ${s}`);
  assert.ok(s.includes(`/webhooks/${MASK}/${MASK}?wait=true`));
  assert.ok(s.includes(`/interactions/${MASK}/${MASK}/callback`));
  assert.equal(redact("short ab", ["ab"]), "short ab", "8 字未満は伏せない");
  const j = redact(JSON.stringify({ op: 2, d: { token: "some-other-secret-value", intents: 1 } }));
  assert.ok(!j.includes("some-other-secret-value"));
  assert.ok(j.includes(`"token":"${MASK}"`));
  // PIN（D8）: A18 の本文の pin と、modal の PIN の欄の値（欄の順はどちらでも）。ほかの欄の値は残す
  const pin = "test-pin-qwxz";
  const p1 = redact(JSON.stringify({ behavior: "allow", confirm: true, pin }));
  assert.ok(!p1.includes(pin) && p1.includes(`"pin":"${MASK}"`), p1);
  const p2 = redact(JSON.stringify({ data: { components: [{ type: 1, components: [{ type: 4, custom_id: "about", value: "keep" }] }, { type: 1, components: [{ type: 4, custom_id: "pin", value: pin }] }] } }));
  assert.ok(!p2.includes(pin) && p2.includes('"value":"keep"'), p2);
  const p3 = redact(JSON.stringify([{ value: pin, type: 4, custom_id: "pin" }, { value: "keep", custom_id: "about" }]));
  assert.ok(!p3.includes(pin) && p3.includes('"value":"keep"'), p3);
});

test("行き先を変える応答（3xx）は追わずに誤りにする（トークンを別の所へ運ばない）", async () => {
  fake.rest.on((r) => r.path === "/api/v10/gateway/bot", { status: 302, headers: { Location: "http://127.0.0.1:9/elsewhere" } });
  await assert.rejects(rest().gatewayBot(), (e: unknown) => e instanceof DiscordHttpError && e.status === 0 && !e.message.includes(TOKEN));
  assert.equal(fake.rest.requests.length, 1, "追わない");
});

test("道: guild の channel の一覧・channel の webhook の一覧（D6）", async () => {
  const r = rest();
  const ch = await r.createChannel("10", { name: "proj", type: 0 });
  await r.createWebhook(ch.id, { name: "san" });
  assert.deepEqual((await r.guildChannels("10")).map((c) => c.name), ["proj"]);
  const hooks = await r.channelWebhooks(ch.id);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0]!.name, "san");
  assert.deepEqual(fake.rest.requests.slice(2).map((x) => `${x.method} ${x.path.replace("/api/v10", "")}`), ["GET /guilds/10/channels", `GET /channels/${ch.id}/webhooks`]);
});
