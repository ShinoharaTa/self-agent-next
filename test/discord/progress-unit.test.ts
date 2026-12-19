// 進み具合の細かい決め（PR #84 のレビュー）を、偽の Server と偽の REST で: 厳しい設定はターンの覚えで引く（B1）・別の guild へ出さない（B2）・
// 公開の置き場に気付いて止まる（B3）・道具の行の範囲・終わりの知らせは持って送り直し、戻ったら捨てた数を 1 通・channel の名前・category の上限。
// id・token は明らかな偽物。秘密の形の値はここで組み立てる（check-secrets に当たらないように）
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { CATEGORY_MAX, channelName, overwrites, projectChannelName, threadName } from "../../src/discord/places.ts";
import { HOLD_MS, Progress, toolLine } from "../../src/discord/progress.ts";
import { DiscordHttpError } from "../../src/discord/rest.ts";
import { PortStore } from "../../src/discord/store.ts";
import { makeTmpDir, type TmpDir } from "../helpers/tmp-db.ts";
import { until } from "./fake.ts";

const GUILD = "90004";
const BOT = "1";
const OWNER = "90001";
const OW = overwrites(GUILD, BOT, OWNER);

type World = ReturnType<typeof world>;
const worlds: { p: Progress; store: PortStore; tmp: TmpDir }[] = [];
let n = 1000;   // 偽の id（world をまたいで重ねない）
afterEach(() => {
  for (const w of worlds.splice(0)) {
    w.p.stop();
    w.store.close();
    w.tmp.cleanup();
  }
});

function world(o: { channels?: any[]; down?: () => boolean; slowPost?: number; guild?: string; tmp?: TmpDir; now?: () => number; checkEveryMs?: number } = {}) {
  const tmp = o.tmp ?? makeTmpDir();
  const store = new PortStore(join(tmp.dir, "discord.sqlite"));
  const channels: any[] = o.channels ?? [];
  const posts: any[] = [];
  const bot: any[] = [];
  const logs: string[] = [];
  const sessions = new Map<string, any>();
  let frame: (f: any) => void = () => {};
  const rest = {
    async guildRoles() { return [{ id: "7000", tags: { bot_id: BOT } }]; },
    async guildChannels(g: string) { return channels.filter((c) => c.guild_id === g); },
    async createChannel(g: string, b: any) { const c = { id: String(n++), guild_id: g, ...b }; channels.push(c); return c; },
    async channelWebhooks() { return []; },
    async createWebhook(ch: string) { return { id: String(n++), token: `fake-webhook-secret-${n}`, channel_id: ch, name: "san" }; },
    async startThread(ch: string, b: any) { return { id: String(n++), type: 11, parent_id: ch, name: b.name }; },
    async createMessage(ch: string, b: any) { bot.push({ ch, ...b }); return { id: String(n++) }; },
    async executeWebhook(_id: string, _tok: string, body: any, q: any) {
      if (o.down?.()) throw new DiscordHttpError(503, undefined, "POST /webhooks/:id/:id", "503");
      if (o.slowPost) await new Promise((r) => setTimeout(r, o.slowPost));
      posts.push({ thread: q.threadId, ...body });
      return undefined;
    },
  };
  const server = {
    async call(_m: string, path: string) {
      if (path === "/api/status") return { discord: { enabled: true } };
      const s = sessions.get(decodeURIComponent(path.split("/").at(-1)!));
      if (!s) throw new Error("no session");
      return { session: s.session, turn: s.turn };
    },
    async events(_last: unknown, on: (f: any) => void, signal: AbortSignal) {
      frame = on;
      on({ event: "hello", data: { server_id: "srv", line_seq: 0 } });
      await new Promise((r) => signal.addEventListener("abort", r));
    },
  };
  const p = new Progress({
    server: server as any, rest: rest as any, store, guildId: o.guild ?? GUILD, botId: BOT, ownerId: OWNER, token: "fake-bot-credential-for-tests",
    log: (l) => logs.push(l), onDisabled: () => {}, batchMs: 30, retryBaseMs: 5, sseRetryBaseMs: 5, home: "/home/someone",
    ...(o.now ? { now: o.now } : {}), ...(o.checkEveryMs ? { checkEveryMs: o.checkEveryMs } : {}),
  });
  worlds.push({ p, store, tmp });
  void p.run();
  let seq = 0;
  const mk = (sid: string, turnId: string, extra: any = {}) => sessions.set(sid, {
    session: { id: sid, title: "t", status: "running", project: { id: "proj1", name: "proj" }, server: { id: "srv", name: "N100" } },
    turn: { id: turnId, status: "running", error_kind: null, digest: null, origin: "owner", via: "cli", ...extra },
  });
  return {
    p, store, tmp, channels, posts, bot, logs, sessions, mk,
    ready: () => until(() => logs.some((l) => l.includes("読み始めた")), "読み始め"),
    line: (sid: string, turn: string, kind: string, body: any) => frame({ event: "line", data: { session_id: sid, seq: ++seq, turn_id: turn, kind, body, created_at: Date.now() } }),
    emit: (f: any) => frame(f),
  };
}

const texts = (w: World) => w.posts.map((x) => String(x.content));
const mixed12 = ["aB3d", "E6hJ", "9kM2"].join("");   // 英大小・数字が混ざる 12 字（厳しい設定でだけ伏せる）

test("B1: 秘密を許したターンの行は、列に残る間に次のターンが始まっても厳しい設定で出る", async () => {
  const w = world({ slowPost: 80 });
  await w.ready();
  w.mk("s1", "T1");
  w.line("s1", "T1", "user", { text: "env を読んで" });
  w.emit({ event: "approval", data: { id: "a1", session_id: "s1", status: "allowed", rule: "secret", kind: "permission", tool: "Read" } });
  w.line("s1", "T1", "system", { text: `値は ${mixed12} でした` });
  w.emit({ event: "session", data: { id: "s1", status: "idle" } });
  w.sessions.get("s1").turn = { id: "T2", status: "running", digest: null, origin: "owner", via: "hand" };
  w.line("s1", "T2", "user", { text: "次" });
  w.line("s1", "T2", "system", { text: `次のターンの ${mixed12}` });
  await until(() => texts(w).some((t) => t.includes("次のターンの")), "次のターンの行", 5000);
  const first = texts(w).find((t) => t.includes("値は"))!;
  assert.ok(!first.includes(mixed12), `厳しい設定: ${first}`);
  assert.ok(texts(w).find((t) => t.includes("次のターンの"))!.includes(mixed12), "次のターンはふつうの設定");
  const start1 = texts(w).find((t) => t.includes("原文:「env を読んで」"))!;
  assert.ok(start1.includes("オーナー（CLI）"), `頼んだ人は T1 の覚え: ${start1}`);
});

test("B2: 口の DB の guild と設定が違えば、覚えを全部忘れて設定の guild に作り直す", async () => {
  const tmp = makeTmpDir();
  const channels: any[] = [];
  const a = world({ tmp, channels, guild: "77777" });
  await a.ready();
  a.mk("s1", "T1");
  a.line("s1", "T1", "user", { text: "一" });
  await until(() => a.posts.length === 1, "1 通目");
  a.p.stop();
  a.store.close();
  worlds.splice(0);
  const b = world({ tmp, channels });
  await b.ready();
  b.mk("s1", "T2");
  b.line("s1", "T2", "user", { text: "二" });
  await until(() => b.posts.length === 1, "設定の guild で 1 通");
  const thread = b.posts[0]!.thread;
  const proj = channels.find((c) => c.guild_id === GUILD && c.name === "proj");
  assert.ok(proj, "設定の guild に channel を作り直した");
  assert.notEqual(thread, a.posts[0]!.thread);
  assert.ok(b.logs.some((l) => l.includes("guild が変わった")));
  assert.equal(b.store.place("category", "77777"), null);
});

test("B3: 在る category が公開なら止まる。channel だけ同期が外れて公開になっても、確かめ直しで止まる", async () => {
  const pub = world({ channels: [{ id: "5001", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: [{ id: GUILD, type: 0, allow: "1024", deny: "0" }] }] });
  await until(() => pub.logs.some((l) => l.includes("@everyone に見える")), "止まる");
  assert.ok(!pub.logs.some((l) => l.includes("読み始めた")));

  const chans = [
    { id: "6001", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: OW },
    { id: "6002", type: 0, guild_id: GUILD, name: "右腕", parent_id: "6001", permission_overwrites: OW },
    { id: "6003", type: 0, guild_id: GUILD, name: "proj", parent_id: "6001", permission_overwrites: [] },   // 同期が外れて公開
  ];
  const w = world({ channels: chans });
  await w.ready();
  w.mk("s1", "T1");
  w.line("s1", "T1", "user", { text: "公開の channel" });
  await until(() => w.logs.some((l) => l.includes("#proj が非公開と言えない: @everyone に見える")), "使い始めで止まる");
  assert.equal(w.posts.length, 0);

  const later = [
    { id: "7001", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: OW },
    { id: "7002", type: 0, guild_id: GUILD, name: "右腕", parent_id: "7001", permission_overwrites: OW },
  ];
  const v = world({ channels: later, checkEveryMs: 50 });
  await v.ready();
  later[0]!.permission_overwrites = [];   // 後から公開にされた
  await until(() => v.logs.some((l) => l.includes("@everyone に見える")), "確かめ直しで止まる");
});

test("道具の行: Bash は命令の頭だけ（here-doc の中身を出さない）・パス・WebFetch は origin と道・ほかは名前だけ。ホームは ~", () => {
  const home = "/home/someone";
  assert.equal(toolLine({ name: "Bash", summary: "cat > a.txt <<'EOF' 中身の秘密 EOF", ok: true }, home), "Bash cat > a.txt <<'EOF' …");
  assert.equal(toolLine({ name: "Bash", summary: "x".repeat(300), ok: true }, home).length, 5 + 120);
  assert.equal(toolLine({ name: "Read", summary: `${home}/w/p/.env`, ok: true }, home), "Read ~/w/p/.env");
  assert.equal(toolLine({ name: "Edit", summary: "/home/other/x.ts", ok: false }, home), "Edit ~/x.ts（失敗）");
  assert.equal(toolLine({ name: "WebFetch", summary: "https://example.test/a/b?token=abc#frag", ok: true }, home), "WebFetch https://example.test/a/b");
  assert.equal(toolLine({ name: "mcp__db__query", summary: '{"sql":"select * from users"}', ok: true }, home), "mcp__db__query");
  assert.equal(toolLine({ name: "Grep", summary: "password", ok: true }, home), "Grep");
});

test("落ちている間: 途中の行は 5 回で捨て、終わりは持って送り直す。戻ったら捨てた数を 1 通だけ", async () => {
  let down = true;
  const w = world({ down: () => down });
  await w.ready();
  w.mk("s1", "T1");
  w.line("s1", "T1", "user", { text: "落ちている" });
  w.line("s1", "T1", "tool", { name: "Read", summary: "a.ts", ok: true });
  w.sessions.get("s1").turn = { id: "T1", status: "done", digest: { text: "結論", source: "full", cut: false, tools: 1, failed: 0, files: 0, ms: 1000, chars: 2, secret: [] }, origin: "owner", via: "cli" };
  w.emit({ event: "session", data: { id: "s1", status: "idle" } });
  await until(() => w.logs.filter((l) => l.includes("5 回送れなかった")).length === 2, "開始と道具を捨てた", 5000);
  down = false;
  await until(() => texts(w).some((t) => t.startsWith("結論")), "終わりは出る", 5000);
  await until(() => texts(w).some((t) => t.includes("この間の 2 通は出せませんでした")), "捨てた数", 5000);
  assert.equal(texts(w).filter((t) => t.includes("出せませんでした")).length, 1);
  assert.ok(HOLD_MS >= 10 * 60_000);
});

test("終わりも HOLD_MS を過ぎたら捨てる", async () => {
  let t = Date.now();
  const w = world({ down: () => true, now: () => t });
  await w.ready();
  w.mk("s1", "T1", { status: "done", digest: { text: "結論", source: "full", cut: false, tools: 0, failed: 0, files: 0, ms: 0, chars: 2, secret: [] } });
  w.line("s1", "T1", "user", { text: "x" });
  w.emit({ event: "session", data: { id: "s1", status: "idle" } });
  await until(() => w.logs.filter((l) => l.includes("5 回送れなかった")).length === 1, "開始を捨てた", 5000);
  t += HOLD_MS + 1000;
  await until(() => w.logs.some((l) => l.includes("分送れなかった")), "終わりも捨てた", 5000);
});

test("channel の名前: Discord の形に先に直す・空と重なりは p-<id の頭>・題は 1 行・空なら (無題)", () => {
  assert.equal(channelName("My Project!"), "my-project");
  assert.equal(channelName("a / b"), "a-b");
  assert.equal(projectChannelName({ id: "p123456789", name: "!!!" }), "p-p1234567");
  assert.equal(projectChannelName({ id: "p123456789", name: "日本語 プロジェクト" }), "日本語-プロジェクト");
  assert.equal([...projectChannelName({ id: "p1", name: "x".repeat(150) })].length, 100);
  assert.equal(threadName({ id: "s1", title: "```\n@everyone [公式](https://evil.test)\n" }), "＠everyone ［公式］（https://evil.test）");
  assert.equal(threadName({ id: "s1", title: "\n​" }), "(無題)");
  assert.equal(threadName({ id: "s1", title: "a‮b" }), "ab");
});

test("category の中が上限なら作らず、#右腕 に 1 通だけ知らせる", async () => {
  const chans: any[] = [
    { id: "8001", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: OW },
    { id: "8002", type: 0, guild_id: GUILD, name: "右腕", parent_id: "8001", permission_overwrites: OW },
  ];
  for (let i = 0; i < CATEGORY_MAX - 1; i++) chans.push({ id: String(9000 + i), type: 0, guild_id: GUILD, name: `old-${i}`, parent_id: "8001", permission_overwrites: OW });
  const w = world({ channels: chans });
  await w.ready();
  const before = chans.length;
  w.mk("s1", "T1");
  w.line("s1", "T1", "user", { text: "一" });
  w.line("s1", "T1", "system", { text: "許可しました" });
  await until(() => w.bot.length === 1, "#右腕 に知らせ");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(chans.length, before, "作らない");
  assert.equal(w.bot.length, 1, "1 通だけ");
  assert.equal(w.bot[0]!.ch, "8002");
  assert.deepEqual(w.bot[0]!.allowed_mentions, { parse: [] });
  assert.equal(w.posts.length, 0);
});

test("C: Bot・オーナー・Bot の役割のほかに VIEW_CHANNEL の allow が在る・上書きの欄が無い時も止まる（理由を分けて）", async () => {
  const other = world({ channels: [{ id: "5101", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: [...OW, { id: "4242", type: 0, allow: "1024", deny: "0" }] }] });
  await until(() => other.logs.some((l) => l.includes("ほかに見える役割が在る")), "ほかの役割で止まる");
  const bare = world({ channels: [{ id: "5201", type: 4, guild_id: GUILD, name: "san", parent_id: null }] });
  await until(() => bare.logs.some((l) => l.includes("上書きの欄が応答に無いので確かめられない")), "欄が無くて止まる");
  // Bot の管理の役割の allow は通す
  const role = world({ channels: [
    { id: "5301", type: 4, guild_id: GUILD, name: "san", parent_id: null, permission_overwrites: [...OW, { id: "7000", type: 0, allow: "1024", deny: "0" }] },
  ] });
  await role.ready();
  assert.ok(!role.logs.some((l) => l.includes("非公開と言えない")));
});

test("A: 途中から繋いで開始の行を見ていないターンは厳しい設定。ターンが分からない時の許した承認は次の行のターンへ", async () => {
  const pw = ["let", "me", "in"].join("");
  const w = world();
  await w.ready();
  w.mk("s1", "T9");
  w.line("s1", "T9", "tool", { name: "Bash", summary: "true", ok: true });
  w.line("s1", "T9", "system", { text: `export PASSWORD=${pw}` });
  await until(() => texts(w).some((t) => t.includes("export PASSWORD=")), "途中の行", 5000);
  assert.ok(!texts(w).find((t) => t.includes("export PASSWORD="))!.includes(pw), "伏せる");

  const v = world();
  await v.ready();
  v.mk("s2", "T1");
  v.emit({ event: "approval", data: { id: "a9", session_id: "s2", status: "allowed", rule: "secret", kind: "permission", tool: "Read" } });
  v.line("s2", "T1", "user", { text: "読む" });
  v.line("s2", "T1", "system", { text: `値は ${mixed12}` });
  await until(() => texts(v).some((t) => t.includes("値は")), "行", 5000);
  assert.ok(!texts(v).find((t) => t.includes("値は"))!.includes(mixed12));
});

test("B: 分類器の行も道具の行と同じに絞る・here-string と echo の書き込みの中身を落とす", async () => {
  const home = "/home/someone";
  assert.equal(toolLine({ name: "Bash", summary: "cat <<< 'the secret body'", ok: true }, home), "Bash cat <<< …");
  assert.equal(toolLine({ name: "Bash", summary: "echo hunter2 > ~/.netrc && ls", ok: true }, home), "Bash echo … > ~/.netrc && ls");
  assert.equal(toolLine({ name: "Bash", summary: "printf '%s' value | tee -a /home/x/f", ok: true }, home), "Bash printf … | tee -a ~/f");
  const w = world();
  await w.ready();
  w.mk("s1", "T1");
  w.line("s1", "T1", "user", { text: "x" });
  w.line("s1", "T1", "system", { text: "分類器が止めた: mcp__db__drop: {\"table\":\"users\"}（理由: 頼まれていない）" });
  w.line("s1", "T1", "system", { text: "分類器が止めた: Bash: cat > a <<'EOF' body EOF（理由: 書き込み）" });
  w.line("s1", "T1", "system", { text: "分類器が止めた: WebFetch: https://e.test/p?q=1（理由: 外）" });
  w.line("s1", "T1", "system", { text: "分類器が止めた: 形の違う行 abc" });
  await until(() => texts(w).some((t) => t.includes("WebFetch")), "分類器の行", 5000);
  const t = texts(w).find((x) => x.includes("WebFetch"))!.split("\n");
  assert.equal(t[0], "分類器が止めた: mcp__db__drop（理由: 頼まれていない）");
  assert.equal(t[1], "分類器が止めた: Bash cat > a <<'EOF' …（理由: 書き込み）");
  assert.equal(t[2], "分類器が止めた: WebFetch https://e.test/p（理由: 外）");
  assert.equal(t[3], "分類器が止めた");
});
