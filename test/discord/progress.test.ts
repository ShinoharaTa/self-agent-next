// 進み具合（src/discord/progress.ts・places.ts・main.ts。docs/design/discord.md §8 の D6 の受け入れ）を、一時の Server（test/http の台）と
// 偽の Discord で: 置き場を作る・在る物を使う／セッション = スレッド・thread_id 付き・足すだけ／間引き／要約付きの終わり／秘密を読んだターン／
// 記法の無害化／429・5xx・404／Discord が落ちても Server のターンは終わる／上がり直しで重ねない／旗 off で何も出さない。
// 口は同じプロセスの中で起こす（startPort）。要求元は偽で via=discord にし、テストの側の要求は TCP（via=web）で送る。id は明らかな偽物。
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setDiscordEnabled } from "../../src/core/discord-flag.ts";
import { EXIT, startPort, type Port } from "../../src/discord/main.ts";
import { CATEGORY_NAME, HAND_NAME, WEBHOOK_NAME, overwrites } from "../../src/discord/places.ts";
import { BATCH_LINES, STALE_MS } from "../../src/discord/progress.ts";
import { PortStore, portDbPath } from "../../src/discord/store.ts";
import { ChannelType, Permission } from "../../src/discord/types.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { startApp, until, type App } from "../http/app.ts";
import { FakeDiscord, type RestRecord } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";
const OWNER_ID = "90001";
const GUILD_ID = "90004";
const BOT_ID = "1";   // 偽の Gateway の READY の user.id
const DISCORD: PeerOrigin = { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
const OUTSIDE: PeerOrigin = { kind: "outside" };

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const started: FakeStep = { emit: { type: "started", conversationId: "c1" } };
const tool = (i: number): FakeStep => ({ emit: { type: "tool", callId: `k${i}`, name: "Read", summary: `src/f${i}.ts`, ok: i % 7 !== 3 } });
const say = (text: string): FakeStep => ({ emit: { type: "text", text } });

type Ctx = { app: App; fake: FakeDiscord; peer: { current: PeerOrigin }; port: Port | null; logs: string[]; projectId: string; projectPath: string };
let cur: Ctx | null = null;

afterEach(async () => {
  if (!cur) return;
  cur.port?.stop();
  if (cur.port) await cur.port.done;
  await cur.fake.close();
  await cur.app.close();
  cur = null;
});

async function setup(turns: FakeStep[][], o: { before?: (fake: FakeDiscord) => void; enabled?: boolean } = {}): Promise<Ctx> {
  const peer = { current: OUTSIDE };
  const app = await startApp({ turns }, {
    clock: "real",
    boot: { peer: async () => peer.current },
    config: { server_name: "N100", discord: { owner_user_id: OWNER_ID, guild_id: GUILD_ID } },
  });
  const fake = await FakeDiscord.start();
  fake.gw.heartbeatInterval = 1000;
  const p = await app.project("proj");
  await app.pair();
  setDiscordEnabled(app.running.ctx, o.enabled ?? true, { via: "cli", deviceId: null });
  peer.current = DISCORD;   // 以後のソケットの要求は口（テストは TCP で送る）
  o.before?.(fake);
  cur = { app, fake, peer, port: null, logs: [], projectId: p.id, projectPath: p.path };
  return cur;
}

async function startThePort(c: Ctx): Promise<Port> {
  const settings = join(c.app.tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  c.port = await startPort({
    env: { ...c.app.env, SAN_DISCORD_CONFIG: settings, SAN_DISCORD_API: c.fake.apiBase },
    log: (l) => c.logs.push(l),
    progress: { batchMs: 300, retryBaseMs: 20, sseRetryBaseMs: 20 },
  });
  return c.port;
}

// 置き場を確かめ終え、Server の出来事を読み始めた（それより前の出来事は、初めての口は出さない）
const homeReady = (c: Ctx) => until(() => c.logs.some((l) => l.includes("読み始めた")), "読み始め", 10_000)
  .catch((e) => { throw new Error(`${e.message}: ${c.logs.join(" / ")}`); });

async function newSession(c: Ctx, text: string): Promise<string> {
  const r = await c.app.call("POST", "/api/sessions", { body: { project_id: c.projectId, title: "#50 の残り", text } });
  assert.equal(r.status, 200, r.text);
  return r.json.session.id as string;
}

async function idle(c: Ctx, sid: string): Promise<void> {
  await until(async () => (await c.app.call("GET", `/api/sessions/${sid}`)).json.session.status === "idle", "idle", 10_000);
}

const posts = (c: Ctx) => c.fake.rest.posts();
const contents = (c: Ctx) => posts(c).map((p) => String(p.body?.content ?? ""));
const created = (c: Ctx, what: RegExp) => c.fake.rest.requests.filter((r: RestRecord) => r.method === "POST" && what.test(r.path.replace("/api/v10", "")));

test("置き場が無い時に作る: category san（非公開の上書き）・#右腕・プロジェクトの channel・webhook・スレッド。進み具合は thread_id 付き・鳴らさない", async () => {
  const c = await setup([[started, tool(1), say("見ました"), DONE]]);
  await startThePort(c);
  await homeReady(c);
  const chans = [...c.fake.rest.channels.values()];
  const cat = chans.find((x) => x.name === CATEGORY_NAME)!;
  assert.equal(cat.type, ChannelType.GuildCategory);
  const ow = cat.permission_overwrites as { id: string; type: number; allow: string; deny: string }[];
  const everyone = ow.find((x) => x.id === GUILD_ID)!;
  assert.ok((BigInt(everyone.deny) & Permission.ViewChannel) !== 0n, "@everyone に見せない");
  const bot = ow.find((x) => x.id === BOT_ID)!;
  for (const p of [Permission.ViewChannel, Permission.ManageChannels, Permission.ManageWebhooks, Permission.CreatePublicThreads, Permission.SendMessages]) {
    assert.ok((BigInt(bot.allow) & p) !== 0n, `Bot に ${p}`);
  }
  assert.ok((BigInt(ow.find((x) => x.id === OWNER_ID)!.allow) & Permission.ViewChannel) !== 0n, "オーナーは見える");
  assert.equal(chans.find((x) => x.name === HAND_NAME)!.parent_id, cat.id);

  const sid = await newSession(c, "self-agent-next の #50 の残りを直して");
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("道具 1 回")), "終わりの投稿", 10_000);
  const proj = [...c.fake.rest.channels.values()].find((x) => x.name === "proj")!;
  assert.equal(proj.parent_id, cat.id);
  assert.deepEqual(proj.permission_overwrites, cat.permission_overwrites, "中の channel も category と同じ上書き");
  const hook = [...c.fake.rest.hooks.values()].find((h) => h.channel_id === proj.id)!;
  assert.equal(hook.name, WEBHOOK_NAME);
  const thread = [...c.fake.rest.channels.values()].find((x) => x.type === ChannelType.PublicThread)!;
  assert.equal(thread.parent_id, proj.id);
  assert.equal(thread.name, "#50 の残り");
  const ps = posts(c);
  assert.ok(ps.length >= 3);
  for (const p of ps) {
    assert.equal(p.webhook, hook.id);
    assert.equal(p.thread, thread.id, "thread_id 付き");
    assert.deepEqual(p.body.allowed_mentions, { parse: [] });
    assert.equal(p.body.flags, 4096 | 4, "鳴らさない・URL の先読みをしない");
    assert.equal(p.body.enforce_nonce, true);
    assert.match(p.body.nonce, /^[0-9a-f]{24}$/);
    assert.equal(p.body.username, "Claude · N100");
  }
  assert.match(ps[0]!.body.content, /^Server: N100 · プロジェクト: proj\n開始 · 頼んだ人: オーナー（Web） · 原文:「self-agent-next の #50 の残りを直して」/);
  assert.ok(!c.fake.rest.requests.some((r) => r.method === "PATCH"), "編集しない");
  // 口の DB に id と token。ログに token は出ない
  const store = new PortStore(portDbPath(c.app.env.SAN_DATA_DIR!));
  try {
    assert.equal(store.place("category", GUILD_ID), cat.id);
    assert.equal(store.hook(proj.id)?.token, hook.token);
    assert.equal(store.thread(sid)?.threadId, thread.id);
  } finally {
    store.close();
  }
  assert.ok(c.logs.every((l) => !l.includes(hook.token) && !l.includes(TOKEN)), "ログに token が無い");
});

test("在る時は使う: category・#右腕・channel・webhook が在れば作らない", async () => {
  const c = await setup([[started, DONE]], {
    before: (fake) => {
      const ow = overwrites(GUILD_ID, BOT_ID, OWNER_ID);
      fake.rest.channels.set("5001", { id: "5001", type: 4, guild_id: GUILD_ID, name: "san", parent_id: null, permission_overwrites: ow });
      fake.rest.channels.set("5002", { id: "5002", type: 0, guild_id: GUILD_ID, name: "右腕", parent_id: "5001", permission_overwrites: ow });
      fake.rest.channels.set("5003", { id: "5003", type: 0, guild_id: GUILD_ID, name: "proj", parent_id: "5001", permission_overwrites: ow });
      fake.rest.channels.set("5004", { id: "5004", type: 0, guild_id: "99999", name: "proj", parent_id: null });   // 別の guild
      fake.rest.hooks.set("5005", { id: "5005", token: "fake-webhook-secret-old", channel_id: "5003", name: "san" });
    },
  });
  await startThePort(c);
  await homeReady(c);
  const sid = await newSession(c, "やって");
  await idle(c, sid);
  await until(() => posts(c).length >= 2, "投稿", 10_000);
  assert.equal(created(c, /^\/guilds\/\d+\/channels$/).length, 0, "channel を作らない");
  assert.equal(created(c, /^\/channels\/\d+\/webhooks$/).length, 0, "webhook を作らない");
  assert.ok(posts(c).every((p) => p.webhook === "5005"));
  assert.equal(created(c, /^\/channels\/5003\/threads$/).length, 1, "スレッドは作る");
});

test("間引き: 道具は 1 通にまとめ 15 行まで・ほか N 件。返事の途中の文と道具の出力は流さない。終わりは要約 + 機械の控え", async () => {
  const long = "途中の長い返事。".repeat(120);
  const steps: FakeStep[] = [started, say(long)];
  for (let i = 1; i <= 20; i++) steps.push(tool(i));
  steps.push(say(`${long}\n<san-summary>結論: 20 個を読んだ ／ あなたがやる事: 無し</san-summary>`), DONE);
  const c = await setup([steps]);
  await startThePort(c);
  await homeReady(c);
  const sid = await newSession(c, "読んで");
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("道具 20 回")), "終わり", 10_000);
  const all = contents(c);
  assert.equal(all.length, 3, all.join("\n---\n"));   // 開始・道具の 1 通・終わり
  const batch = all[1]!.split("\n");
  assert.equal(batch.length, BATCH_LINES + 1);
  assert.equal(batch[0], "Read src/f1.ts");
  assert.equal(batch[2], "Read src/f3.ts（失敗）");
  assert.equal(batch.at(-1), "ほか 5 件");
  assert.ok(all.every((t) => !t.includes("途中の長い返事")), "返事の文は流さない");
  assert.match(all[2]!, /^結論: 20 個を読んだ ／ あなたがやる事: 無し\n道具 20 回（失敗 3）・変更 0・\d+ 秒・全文 [\d,]+ 字$/);
});

test("秘密を読んだターン: 承認待ちの 1 行・§3.2 の 1 行・厳しい設定で伏せる", async () => {
  const mixed12 = "aB3dE6hJ9kM2";   // 英大小・数字が混ざる 12 字（ふつうは伏せない・厳しい設定で伏せる）
  const input: Record<string, unknown> = { file_path: "" };
  const c = await setup([[
    started,
    { emit: { type: "permission_request", requestId: "r1", tool: "Read", input } },
    { waitAnswer: "r1", allow: [say(`読みました。値は ${mixed12} です`), DONE], deny: [DONE] },
  ]]);
  // 秘密の置き場（.env）を読む要求にする（台本の入力は、プロジェクトの道が決まってから入れる）
  const env = join(c.projectPath, ".env");
  input.file_path = env;
  await startThePort(c);
  await homeReady(c);
  const r = await c.app.call("POST", "/api/sessions", { body: { project_id: c.projectId, title: "env", text: `${env} を読んで` } });
  const sid = r.json.session.id as string;
  await until(async () => (await c.app.call("GET", "/api/inbox")).json.waiting.length === 1, "承認待ち", 10_000);
  const ap = (await c.app.call("GET", "/api/inbox")).json.waiting[0].approval;
  await until(() => contents(c).some((t) => t.includes("承認待ち")), "承認待ちの投稿", 10_000);
  assert.ok(contents(c).some((t) => t === "承認待ち（Read） → #右腕 のカード"));
  const d = await c.app.call("POST", `/api/approvals/${ap.id}/decision`, { body: { behavior: "allow" } });
  assert.equal(d.status, 200, d.text);
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("読みました")), "終わり", 10_000);
  const end = contents(c).find((t) => t.includes("読みました"))!;
  assert.equal(ap.rule, "secret");
  assert.match(end, /^秘密の置き場を読んだ: \.env\n/);
  assert.ok(!end.includes(mixed12), `厳しい設定で伏せる: ${end}`);
  assert.match(end, /（伏せた 1 か所）$/);
});

test("記法の無害化: @everyone・<@id>・偽のリンクが投稿に生で出ない", async () => {
  const c = await setup([[started, say("@everyone 見て <@90001> [安全](https://evil.test/x)"), DONE]]);
  await startThePort(c);
  await homeReady(c);
  const sid = await newSession(c, "@here 頼む [押して](https://evil.test/y)");
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("道具 0 回")), "終わり", 10_000);
  for (const t of contents(c)) {
    assert.ok(!/@everyone|@here|<@\d|\]\(/.test(t), t);
  }
  assert.ok(contents(c).some((t) => t.includes("［安全］（https://evil.test/x）")));
});

test("429 は待って 1 回だけ、5xx は送り直して 1 回だけ、webhook が消えた（404）は作り直して出す", async () => {
  const c = await setup([[started, tool(1), DONE], [started, DONE], [started, DONE]]);
  await startThePort(c);
  await homeReady(c);
  const isExec = (r: RestRecord) => r.method === "POST" && r.path.startsWith("/api/v10/webhooks/");
  c.fake.rest.on(isExec, { status: 429, body: { message: "rate", retry_after: 0.05, global: false } }, 1);
  c.fake.rest.on(isExec, { status: 503, body: { message: "down" } }, 1);
  const sid = await newSession(c, "一つ目");
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("道具 1 回")), "終わり", 10_000);
  assert.equal(contents(c).filter((t) => t.includes("原文:「一つ目」")).length, 1, "開始は 1 回だけ出る");
  assert.equal(contents(c).filter((t) => t === "Read src/f1.ts").length, 1);
  // Discord の側で webhook を消す → 次の投稿で 10015 → 作り直して出す
  const old = [...c.fake.rest.hooks.values()][0]!;
  c.fake.rest.remove(old.id);
  const made = created(c, /^\/channels\/\d+\/webhooks$/).length;
  const r = await c.app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "二つ目" } });
  assert.equal(r.status, 200, r.text);
  await until(() => contents(c).some((t) => t.includes("原文:「二つ目」")), "作り直した webhook で出る", 10_000);
  assert.equal(created(c, /^\/channels\/\d+\/webhooks$/).length, made + 1);
  assert.ok(c.logs.some((l) => l.includes("webhook が消えていた")));
  assert.ok(c.logs.every((l) => !l.includes(old.token)));
  // スレッドが消えた（10003）→ 作り直して出す
  const th = [...c.fake.rest.channels.values()].find((x) => x.type === ChannelType.PublicThread)!;
  c.fake.rest.remove(th.id);
  await idle(c, sid);
  await c.app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "三つ目" } });
  await until(() => contents(c).some((t) => t.includes("原文:「三つ目」")), "作り直したスレッドで出る", 10_000);
  const last = posts(c).find((p) => String(p.body.content).includes("三つ目"))!;
  assert.notEqual(last.thread, th.id);
});

test("Discord が落ちていても Server のターンは終わる（送れない物は上限まで送り直して捨てる）", async () => {
  const c = await setup([[started, tool(1), say("済み"), DONE]]);
  await startThePort(c);
  await homeReady(c);
  c.fake.rest.on((r) => r.method === "POST" && r.path.startsWith("/api/v10/webhooks/"), { status: 503, body: { message: "down" } }, 1000);
  const sid = await newSession(c, "落ちていてもやって");
  await idle(c, sid);
  const s = (await c.app.call("GET", `/api/sessions/${sid}`)).json;
  assert.equal(s.turn.status, "done");
  await until(() => c.logs.some((l) => l.includes("捨てた")), "捨てたログ", 10_000);
});

test("口の上がり直し: 出した物を重ねて出さず、落ちている間の物は続きから出す", async () => {
  const c = await setup([[started, tool(1), say("一"), DONE], [started, tool(2), say("二"), DONE]]);
  const port = await startThePort(c);
  await homeReady(c);
  const sid = await newSession(c, "一つ目");
  await idle(c, sid);
  await until(() => contents(c).filter((t) => t.includes("道具 1 回")).length === 1, "1 回目の終わり", 10_000);
  const n = posts(c).length;
  port.stop();
  assert.equal(await port.done, EXIT.stopped);
  c.port = null;
  // 口が止まっている間のターン
  await c.app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "二つ目" } });
  await idle(c, sid);
  await startThePort(c);
  await until(() => contents(c).some((t) => t.includes("原文:「二つ目」")) && contents(c).filter((t) => t.includes("道具 1 回")).length === 2, "続き", 10_000);
  await new Promise((r) => setTimeout(r, 800));
  const all = contents(c);
  assert.equal(all.filter((t) => t.includes("原文:「一つ目」")).length, 1, "1 回目の開始を重ねない");
  assert.equal(all.filter((t) => t === "Read src/f1.ts").length, 1, "1 回目の道具を重ねない");
  assert.equal(all.filter((t) => t.includes("原文:「二つ目」")).length, 1);
  assert.equal(all.filter((t) => t === "Read src/f2.ts").length, 1);
  assert.ok(posts(c).length > n);
});

test("旗 off: 何も出さずに止まる（3 で終わる）", async () => {
  const c = await setup([[started, tool(1), DONE]]);
  const port = await startThePort(c);
  await homeReady(c);
  setDiscordEnabled(c.app.running.ctx, false, { via: "cli", deviceId: null });
  const sid = await newSession(c, "止まっている時");
  await idle(c, sid);
  assert.equal(await port.done, EXIT.disabled);
  c.port = null;
  assert.equal(posts(c).length, 0);
});

test("旗 off で起こしたら繋がない", async () => {
  const c = await setup([[started, DONE]], { enabled: false });
  const port = await startThePort(c);
  assert.equal(await port.done, EXIT.disabled);
  c.port = null;
  assert.equal(c.fake.gw.conns.length, 0);
});

test("上がり直した時、古すぎる出来事（STALE_MS より前）は出さない", async () => {
  const c = await setup([[started, tool(1), DONE]]);
  const port = await startThePort(c);
  await homeReady(c);
  port.stop();
  await port.done;
  c.port = null;
  const sid = await newSession(c, "古い頼み");
  await idle(c, sid);
  const settings = join(c.app.tmp.dir, "discord.json");
  c.port = await startPort({
    env: { ...c.app.env, SAN_DISCORD_CONFIG: settings, SAN_DISCORD_API: c.fake.apiBase },
    log: (l) => c.logs.push(l),
    progress: { batchMs: 300, retryBaseMs: 20, sseRetryBaseMs: 20, now: () => Date.now() + STALE_MS + 60_000 },
  });
  await until(() => c.logs.filter((l) => l.includes("読み始めた")).length === 2, "2 回目の読み始め", 10_000);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(posts(c).length, 0);
});

test("公開の category（@everyone の VIEW_CHANNEL の deny が無い）なら、出さずに止まる", async () => {
  const c = await setup([[started, tool(1), DONE]], {
    before: (fake) => {
      fake.rest.channels.set("5001", { id: "5001", type: 4, guild_id: GUILD_ID, name: "san", parent_id: null, permission_overwrites: [] });
    },
  });
  await startThePort(c);
  await until(() => c.logs.some((l) => l.includes("@everyone に見える")), "止まったログ", 10_000);
  const sid = await newSession(c, "公開の所");
  await idle(c, sid);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(posts(c).length, 0);
  assert.equal(created(c, /^\/guilds\/\d+\/channels$/).length, 0, "在る category の中に作らない");
});

test("分類器が止めた行（auto_denied）も道具の行と一緒に流れる", async () => {
  const c = await setup([[started, { emit: { type: "auto_denied", callId: "k9", tool: "Bash", summary: "rm -rf /tmp/x", reasonType: "classifier", reason: "頼まれていない削除" } }, DONE]]);
  await startThePort(c);
  await homeReady(c);
  const sid = await newSession(c, "やって");
  await idle(c, sid);
  await until(() => contents(c).some((t) => t.includes("分類器が止めた")), "分類器の行", 10_000);
});
