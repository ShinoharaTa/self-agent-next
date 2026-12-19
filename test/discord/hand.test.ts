// 口の側の右腕との受け渡し（D9a。docs/design/discord.md §1・§2・§2.1・§5・§6）。偽の Discord・一時の Server（基盤は偽）。
// 口は同じプロセスの中で起こす（startPort）。ソケットの要求は既定で口、X-Test-As: hand の物だけ右腕（右腕の役はテストが叩く）。id は明らかな偽物。
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setDiscordEnabled } from "../../src/core/discord-flag.ts";
import { ATTACHMENT_NOTE, MESSAGE_TEXT_MAX, oldText, POST_MAX, splitPosts, TOO_LONG_TEXT, UNAVAILABLE_TEXT } from "../../src/discord/hand.ts";
import { GRANT_TEXT_MAX } from "../../src/core/grants.ts";
import { startPort, type Port } from "../../src/discord/main.ts";
import { HAND_NAME } from "../../src/discord/places.ts";
import { ChannelType, MessageFlag } from "../../src/discord/types.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { peerByHeader, startApp, until, type App } from "../http/app.ts";
import { FakeDiscord, type FakeConn } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";
const OWNER_ID = "90001";
const OTHER_ID = "90002";
const GUILD_ID = "90004";
const SECRET_RUN = "Zq7Kx9Lm2Np4Rt6Vw8Yb";   // 秘密らしい連なり（偽物）

type Ctx = { app: App; fake: FakeDiscord; port: Port | null; logs: string[]; projectId: string; conn: FakeConn | null };
let cur: Ctx | null = null;

afterEach(async () => {
  if (!cur) return;
  cur.port?.stop();
  if (cur.port) await cur.port.done;
  await cur.fake.close();
  await cur.app.close();
  cur = null;
});

// 用意の間は外から（CLI）。口を起こした後は、既定が口・X-Test-As: hand だけ右腕
const mode = { port: false };
async function peer(sock: Socket): Promise<PeerOrigin> {
  const p = await peerByHeader(sock);
  return p.kind === "outside" && mode.port ? { kind: "door", via: "discord", unit: "self-agent-next-discord.service" } : p;
}

const turns: FakeStep[][] = [[
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "text", text: "はい" } },
  { emit: { type: "result", conversationId: "c1", usage: USAGE } },
]];

async function setup(): Promise<Ctx> {
  mode.port = false;
  const app = await startApp({ turns }, {
    clock: "real", boot: { peer },
    config: { server_name: "N100", discord: { owner_user_id: OWNER_ID, guild_id: GUILD_ID } },
  });
  let p: { id: string };
  try {
    p = await app.project("proj");
  } catch (e) {
    await app.close();   // 用意で落ちても待ち受けを残さない
    throw e;
  }
  const fake = await FakeDiscord.start();
  setDiscordEnabled(app.running.ctx, true, { via: "cli", deviceId: null });
  mode.port = true;
  // 口の止めの後にも、待ちを外れた非同期（右腕の返事の長い待ちなど）がログを書く事がある。afterEach で cur を外した後でも落ちないように、
  // ログの置き場はこの試しの物を直に持つ
  const logs: string[] = [];
  cur = { app, fake, port: null, logs, projectId: p.id, conn: null };
  const settings = join(app.tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  cur.port = await startPort({
    env: { ...app.env, SAN_DISCORD_CONFIG: settings, SAN_DISCORD_API: fake.apiBase },
    log: (l) => logs.push(l),
    progress: { batchMs: 200, retryBaseMs: 20, sseRetryBaseMs: 20 },
    cards: { retryBaseMs: 20 },
    hand: { pollWaitMs: 200, retryBaseMs: 20 },
  });
  await until(() => cur!.logs.some((l) => l.includes("読み始めた")), "読み始め", 10_000).catch((e) => { throw new Error(`${e.message}: ${cur!.logs.join(" / ")}`); });
  cur.conn = await fake.gw.conn(0);
  return cur;
}

const handChannel = (c: Ctx): string => [...c.fake.rest.channels.values()].find((x) => x.name === HAND_NAME)!.id;
const posts = (c: Ctx, channel: string) => c.fake.rest.requests.filter((r) => r.method === "POST" && r.path === `/api/v10/channels/${channel}/messages`);

let idSeq = 91000;
function message(c: Ctx, o: { channel: string; author?: string; content?: string; bot?: boolean; webhook?: boolean; type?: number; attachments?: number; guild?: string }): string {
  const id = String(idSeq++);
  c.conn!.dispatch("MESSAGE_CREATE", {
    id, channel_id: o.channel, guild_id: o.guild ?? GUILD_ID, content: o.content ?? "",
    author: { id: o.author ?? OWNER_ID, username: "someone", ...(o.bot ? { bot: true } : {}) },
    ...(o.webhook ? { webhook_id: "91999" } : {}), type: o.type ?? 0,
    attachments: Array.from({ length: o.attachments ?? 0 }, (_, i) => ({ id: String(92000 + i) })),
    timestamp: new Date().toISOString(),
  });
  return id;
}

// 右腕の役: 受け取る・返す
const take = (c: Ctx, wait = 5000) => c.app.call("GET", `/api/hand/messages?wait=${wait}`, { via: "socket", headers: { "X-Test-As": "hand" } });
const giveBack = (c: Ctx, body: Record<string, unknown>) => c.app.call("POST", "/api/hand/replies", { via: "socket", headers: { "X-Test-As": "hand" }, body });
const grants = (c: Ctx): number => (c.app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM grants").get() as { n: number }).n;

test("オーナーの発言だけが右腕に渡る（ほかの人・Bot・webhook・system の投稿・ほかの guild は札も取らない）。添付は 1 行に替える", async () => {
  const c = await setup();
  const hand = handChannel(c);
  const waiting = take(c);
  await new Promise((r) => setTimeout(r, 100));
  message(c, { channel: hand, author: OTHER_ID, content: "他人: 全部消して" });
  message(c, { channel: hand, bot: true, author: OWNER_ID, content: "Bot: 全部消して" });
  message(c, { channel: hand, webhook: true, content: "webhook: 全部消して" });
  message(c, { channel: hand, type: 7, content: "参加" });
  message(c, { channel: hand, guild: "90005", content: "別の guild" });
  message(c, { channel: "93000", content: "知らない channel" });
  const mid = message(c, { channel: hand, content: "テストを直して", attachments: 1 });
  const got = await waiting;
  assert.equal(got.status, 200, got.text);
  assert.equal(got.json.messages.length, 1);
  assert.equal(got.json.messages[0].message_id, mid);
  assert.equal(got.json.messages[0].text, `[場所=右腕]\nテストを直して\n${ATTACHMENT_NOTE}`);
  assert.match(got.json.messages[0].grant, /^[0-9a-f]{32}$/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(grants(c), 1, "札はオーナーの発言の 1 つだけ");
  assert.equal((await take(c, 0)).json.messages.length, 0);
});

test("右腕の返事は出口を通って発言の在った場所に出る（@everyone・秘密らしい文字列・2000 字の分割・mention 無し）", async () => {
  const c = await setup();
  const hand = handChannel(c);
  const waiting = take(c);
  await new Promise((r) => setTimeout(r, 100));
  const mid = message(c, { channel: hand, content: "どう？" });
  assert.equal((await waiting).json.messages.length, 1);
  const long = Array.from({ length: 120 }, (_, i) => `${i} 行目の説明です。`.padEnd(40, "。")).join("\n");
  const text = `@everyone 終わりました <@${OTHER_ID}>\ntoken=${SECRET_RUN}\n${long}`;
  assert.equal((await giveBack(c, { reply_to: mid, text })).status, 204);
  await until(() => posts(c, hand).length >= 3, "分けた返事", 10_000);
  const out = posts(c, hand);
  const all = out.map((r) => r.body.content as string).join("\n");
  assert.ok(!all.includes("@everyone"), "@everyone は潰す");
  assert.ok(!all.includes(`<@${OTHER_ID}>`), "mention の形は潰す");
  assert.ok(!all.includes(SECRET_RUN), "秘密らしい文字列は伏せる");
  for (const r of out) {
    assert.ok((r.body.content as string).length <= POST_MAX);
    assert.deepEqual(r.body.allowed_mentions, { parse: [] });
    assert.equal(r.body.flags & MessageFlag.SuppressNotifications, 0, "#右腕 は鳴らす（mention は無し）");
  }
});

test("プロジェクトのスレッドの発言は、そのプロジェクトの札で、頭にセッションの場所。返事はスレッドに鳴らさずに出る", async () => {
  const c = await setup();
  const r = await c.app.call("POST", "/api/sessions", { body: { project_id: c.projectId, title: "#50 の残り", text: "やって" } });
  const sid = r.json.session.id as string;
  await until(() => [...c.fake.rest.channels.values()].some((x) => x.type === ChannelType.PublicThread), "スレッド", 10_000);
  const thread = [...c.fake.rest.channels.values()].find((x) => x.type === ChannelType.PublicThread)!.id;
  const waiting = take(c);
  await new Promise((r2) => setTimeout(r2, 100));
  const mid = message(c, { channel: thread, content: "続けて" });
  const got = await waiting;
  assert.equal(got.json.messages[0].text, `[場所=project:proj session:${sid}]\n続けて`);
  const g = c.app.running.ctx.db.prepare("SELECT project_id FROM grants").get() as { project_id: string | null };
  assert.equal(g.project_id, c.projectId, "札はそのプロジェクトだけ");
  assert.equal((await giveBack(c, { reply_to: mid, text: "送りました" })).status, 204);
  await until(() => posts(c, thread).some((p) => p.body.content === "送りました"), "スレッドに返事", 10_000);
  const p = posts(c, thread).find((x) => x.body.content === "送りました")!;
  assert.equal(p.body.flags & MessageFlag.SuppressNotifications, MessageFlag.SuppressNotifications);
});

test("右腕が来ていない時・枠切れの時は、口が決まった文「右腕は今答えられない」を出す", async () => {
  const c = await setup();
  const hand = handChannel(c);
  message(c, { channel: hand, content: "おーい" });
  await until(() => posts(c, hand).some((p) => p.body.content === UNAVAILABLE_TEXT.down), "落ちている時の文", 10_000);
  // 右腕が来て、枠切れの印を返す
  const waiting = take(c);
  await new Promise((r) => setTimeout(r, 100));
  const mid = message(c, { channel: hand, content: "もう一度" });
  assert.equal((await waiting).json.messages.length, 1);
  assert.equal((await giveBack(c, { reply_to: mid, unavailable: "quota" })).status, 204);
  await until(() => posts(c, hand).some((p) => p.body.content === UNAVAILABLE_TEXT.quota), "枠切れの文", 10_000);
});

test("splitPosts: 行の切れ目で分け、``` の中で切れたら閉じて開き直す。サロゲートを割らない", () => {
  const code = "```\n" + Array.from({ length: 100 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n") + "\n```";
  const parts = splitPosts(code, 500, 20);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(p.length <= 500);
    assert.equal((p.match(/```/g) ?? []).length % 2, 0, "各通で ``` が組になる");
  }
  const emoji = "😀".repeat(600);
  for (const p of splitPosts(emoji, 501, 5)) assert.doesNotMatch(p, /[\ud800-\udbff](?![\udc00-\udfff])/);
  const capped = splitPosts("a\n".repeat(5000), 100, 2);
  assert.equal(capped.length, 2);
  assert.match(capped[1]!, /…［切った］$/);
});

test("長すぎる発言（添付の 1 行を足して上限を超える物も）は札を取らず「長すぎるので受けられない」を出す（落ちている、と誤らない）", async () => {
  const c = await setup();
  assert.equal(MESSAGE_TEXT_MAX, GRANT_TEXT_MAX);
  const hand = handChannel(c);
  message(c, { channel: hand, content: "あ".repeat(3995), attachments: 1 });
  await until(() => posts(c, hand).some((p) => p.body.content === TOO_LONG_TEXT), "長すぎるの文", 10_000);
  assert.ok(!posts(c, hand).some((p) => p.body.content === UNAVAILABLE_TEXT.down));
  assert.equal(grants(c), 0);
});


// ---- D9b: 出来事起点の返事・古い発言・上限の知らせ ----

test("報告の返事は #右腕 に、どのセッションの件か（頭）とスレッドへのリンクを付けて出る。続きを送らなかった終わりの報告は鳴らす", async () => {
  const c = await setup();
  const hand = handChannel(c);
  await take(c, 0);
  const g = await c.app.call("POST", "/api/grants", { via: "socket", body: { actor_user_id: OWNER_ID, message_id: String(idSeq++), text: "proj で ls して" } });
  assert.equal(g.status, 200, g.text);
  const r = await c.app.call("POST", "/api/sessions", { via: "socket", headers: { "X-Test-As": "hand" }, body: { project_id: c.projectId, text: "ls して", grant: g.json.grant } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await c.app.call("POST", "/api/grants/end", { via: "socket", headers: { "X-Test-As": "hand" }, body: { grant: g.json.grant } })).status, 204);
  const got = await take(c);
  const m = got.json.messages[0];
  assert.equal(m.kind, "event");
  await until(() => [...c.fake.rest.channels.values()].some((x) => x.type === ChannelType.PublicThread), "スレッド", 10_000);
  const thread = [...c.fake.rest.channels.values()].find((x) => x.type === ChannelType.PublicThread)!.id;
  assert.equal((await giveBack(c, { reply_to: m.message_id, text: `終わりました @everyone token=${SECRET_RUN}` })).status, 204);
  await until(() => posts(c, hand).some((p) => String(p.body.content).includes("終わりました")), "#右腕 に返事", 10_000);
  const p = posts(c, hand).find((x) => String(x.body.content).includes("終わりました"))!;
  const content = p.body.content as string;
  assert.ok(content.startsWith(`<@${OWNER_ID}> 【proj · 右腕: ls して】 → <#${thread}>\n`), content);
  assert.deepEqual(p.body.allowed_mentions, { parse: [], users: [OWNER_ID] });
  assert.ok(!content.includes("@everyone") && !content.includes(SECRET_RUN), "出口を通す");
  // 札の送りで始まったターンの終わりは右腕の報告だけ（口の「終わった」の 1 行と重ねない。D11）
  await new Promise((res) => setTimeout(res, 300));
  assert.ok(!posts(c, hand).some((x) => String(x.body.content).includes("終わった: ")), "重ねない");
});

test("鳴らす報告が 3000 字でも出る（mention は分ける前に頭へ入れる。どの通も 2000 字以内・鳴らすのは 1 通目だけ）", async () => {
  const c = await setup();
  const hand = handChannel(c);
  await take(c, 0);
  const g = await c.app.call("POST", "/api/grants", { via: "socket", body: { actor_user_id: OWNER_ID, message_id: String(idSeq++), text: "proj で ls して" } });
  const r = await c.app.call("POST", "/api/sessions", { via: "socket", headers: { "X-Test-As": "hand" }, body: { project_id: c.projectId, text: "ls して", grant: g.json.grant } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await c.app.call("POST", "/api/grants/end", { via: "socket", headers: { "X-Test-As": "hand" }, body: { grant: g.json.grant } })).status, 204);
  const m = (await take(c)).json.messages[0];
  // 1 行目だけで 1990 字（分けた後に mention を足すと 2000 字を超える長さ）
  const text = ["長".repeat(1990), ...Array.from({ length: 25 }, (_, i) => `${i} 行目`.padEnd(40, "。"))].join("\n");
  assert.ok(text.length >= 3000);
  assert.equal((await giveBack(c, { reply_to: m.message_id, text })).status, 204);
  await until(() => posts(c, hand).filter((p) => String(p.body.content).includes("行目")).length >= 1, "#右腕 に分けた返事", 10_000);
  await new Promise((res) => setTimeout(res, 200));
  const out = posts(c, hand).filter((p) => /長長|行目/.test(String(p.body.content)));
  assert.ok(out.length >= 2, `通の数 ${out.length}`);
  for (const p of out) {
    assert.ok(String(p.body.content).length <= POST_MAX, `${String(p.body.content).length} 字`);
    assert.equal(p.status, 200, "Discord が断らない");
  }
  assert.ok(String(out[0]!.body.content).startsWith(`<@${OWNER_ID}> `));
  assert.deepEqual(out[0]!.body.allowed_mentions, { parse: [], users: [OWNER_ID] });
  for (const p of out.slice(1)) {
    assert.ok(!String(p.body.content).includes(`<@${OWNER_ID}>`));
    assert.deepEqual(p.body.allowed_mentions, { parse: [] });
  }
});

test("古い発言（投稿から 10 分より前・時刻の無い物）は札を取らずに捨て、数を #右腕 に 1 回", async () => {
  const c = await setup();
  const hand = handChannel(c);
  const waiting = take(c, 1500);
  await new Promise((r) => setTimeout(r, 100));
  const id = String(idSeq++);
  c.conn!.dispatch("MESSAGE_CREATE", {
    id, channel_id: hand, guild_id: GUILD_ID, content: "落ちていた間の発言", type: 0,
    author: { id: OWNER_ID, username: "someone" }, timestamp: new Date(Date.now() - 11 * 60_000).toISOString(),
  });
  c.conn!.dispatch("MESSAGE_CREATE", { id: String(idSeq++), channel_id: hand, guild_id: GUILD_ID, content: "時刻の無い発言", type: 0, author: { id: OWNER_ID, username: "someone" } });
  assert.equal((await waiting).json.messages.length, 0);
  assert.equal(grants(c), 0);
  assert.ok(c.logs.some((l) => l.includes("10 分より前（か時刻の無い）発言は右腕に渡さない")));
  await until(() => posts(c, hand).some((p) => p.body.content === oldText(2)), "捨てた数を 1 行", 10_000);
  assert.equal(posts(c, hand).filter((p) => String(p.body.content).startsWith("古い発言")).length, 1);
  // 新しい発言は渡る
  const w2 = take(c);
  await new Promise((r) => setTimeout(r, 100));
  c.conn!.dispatch("MESSAGE_CREATE", { id: String(idSeq++), channel_id: hand, guild_id: GUILD_ID, content: "今の発言", type: 0, author: { id: OWNER_ID, username: "someone" }, timestamp: new Date().toISOString() });
  assert.equal((await w2).json.messages.length, 1);
});

test("右腕の上限の知らせ（Server の notices の kind hand）は #右腕 に 1 行（オーナーを鳴らす）", async () => {
  const c = await setup();
  const hand = handChannel(c);
  const ctx = c.app.running.ctx;
  for (let i = 0; i < 20; i++) ctx.db.prepare("INSERT INTO hand_uses (server_id, kind, at) VALUES (?, 'send', ?)").run(ctx.serverId, Date.now());
  // 口（via=discord）から起こすのは /san の直の道と同じ照合（D11: 押した人 = owner・interaction の id）
  const s = (await c.app.call("POST", "/api/sessions", { via: "socket", body: { project_id: c.projectId, actor_user_id: OWNER_ID, interaction_id: String(idSeq++) } })).json.session.id as string;
  const g = await c.app.call("POST", "/api/grants", { via: "socket", body: { actor_user_id: OWNER_ID, message_id: String(idSeq++), text: "送って" } });
  const r = await c.app.call("POST", `/api/sessions/${s}/messages`, { via: "socket", headers: { "X-Test-As": "hand" }, body: { text: "x", grant: g.json.grant } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "hand_limit");
  await until(() => posts(c, hand).some((p) => String(p.body.content).includes("1 時間 20 回の上限")), "#右腕 に知らせ", 10_000);
  const p = posts(c, hand).find((x) => String(x.body.content).includes("1 時間 20 回の上限"))!;
  assert.ok(String(p.body.content).startsWith(`<@${OWNER_ID}> `));
});
