// /san の slash command（D11。docs/design/discord.md §1.1・§2「右腕を通さない道」・§3.2 の (3)・§8.1・§8 の D11）。偽の Discord・一時の Server（基盤は偽）。
// 口は同じプロセスの中で起こす（startPort）。登録（起動の時に guild の command・2 回目は差分なし・scope が無い時）・6 つの命令・オーナーでない人・
// ほかの guild・DM・autocomplete・full（押した人だけ・秘密のターンは出さない・長い全文の分割）。id は明らかな偽物
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setDiscordEnabled } from "../../src/core/discord-flag.ts";
import { COMMAND, SAY } from "../../src/discord/commands.ts";
import { startPort, type Port, type PortOptions } from "../../src/discord/main.ts";
import { HAND_NAME } from "../../src/discord/places.ts";
import { MessageFlag } from "../../src/discord/types.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { peerByHeader, startApp, until, type App } from "../http/app.ts";
import { FakeDiscord, type FakeConn } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";
const OWNER_ID = "90001";
const OTHER_ID = "90002";
const GUILD_ID = "90004";
const LONG = Array.from({ length: 140 }, (_, i) => `${i} 行目の返事です。`.padEnd(40, "。")).join("\n");   // 約 5600 字

type Ctx = { app: App; fake: FakeDiscord; port: Port | null; logs: string[]; projectId: string; conn: FakeConn | null; settings: string };
let cur: Ctx | null = null;
const ports: Port[] = [];

afterEach(async () => {
  for (const p of ports.splice(0)) {
    p.stop();
    await p.done;
  }
  if (!cur) return;
  await cur.fake.close();
  await cur.app.close();
  cur = null;
});

// 用意の間は外から（CLI）。口を起こした後は、既定が口
const mode = { port: false };
async function peer(sock: Socket): Promise<PeerOrigin> {
  const p = await peerByHeader(sock);
  return p.kind === "outside" && mode.port ? { kind: "door", via: "discord", unit: "self-agent-next-discord.service" } : p;
}

const turns: FakeStep[][] = [
  [{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "text", text: LONG } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }],
  [{ emit: { type: "started", conversationId: "c1" } }, { hang: true }],
];

async function boot(c: Ctx, extra: Partial<PortOptions> = {}): Promise<Port> {
  const p = await startPort({
    env: { ...c.app.env, SAN_DISCORD_CONFIG: c.settings, SAN_DISCORD_API: c.fake.apiBase },
    log: (l) => c.logs.push(l),
    progress: { batchMs: 200, retryBaseMs: 20, sseRetryBaseMs: 20 },
    cards: { retryBaseMs: 20 },
    hand: { pollWaitMs: 200, retryBaseMs: 20 },
    ...extra,
  });
  ports.push(p);
  await until(() => p.registered() !== null, "READY", 10_000);
  return p;
}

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
    await app.close();
    throw e;
  }
  const fake = await FakeDiscord.start();
  setDiscordEnabled(app.running.ctx, true, { via: "cli", deviceId: null });
  mode.port = true;
  const settings = join(app.tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  cur = { app, fake, port: null, logs: [], projectId: p.id, conn: null, settings };
  cur.port = await boot(cur);
  await until(() => cur!.logs.some((l) => l.includes("読み始めた")), "読み始め", 10_000).catch((e) => { throw new Error(`${e.message}: ${cur!.logs.join(" / ")}`); });
  cur.conn = await fake.gw.conn(0);
  await cur.port.registered();
  return cur;
}

const handChannel = (c: Ctx): string => [...c.fake.rest.channels.values()].find((x) => x.name === HAND_NAME)!.id;
const commandPosts = (c: Ctx) => c.fake.rest.requests.filter((r) => r.method === "POST" && /\/commands$/.test(r.path));

// /san を押す。callback（と、考え中なら書き換え・followup）を待って返す
async function run(c: Ctx, o: Parameters<FakeDiscord["rest"]["command"]>[0]): Promise<{ cb: any; original: any; followups: any[] }> {
  const i = c.fake.rest.command({ channelId: handChannel(c), ...o });
  c.conn!.dispatch("INTERACTION_CREATE", i);
  await until(() => c.fake.rest.callbacks(i.id).length > 0, "callback", 10_000);
  const cb = c.fake.rest.callbacks(i.id)[0]!.body;
  if (cb.type !== 5) return { cb, original: null, followups: [] };
  await until(() => c.fake.rest.originals(i.token).length > 0, "書き換え", 10_000);
  await new Promise((r) => setTimeout(r, 100));
  const followups = c.fake.rest.followups().filter((r) => r.path.endsWith(`/${i.token}`)).map((r) => r.body);
  return { cb, original: c.fake.rest.originals(i.token)[0]!.body, followups };
}

const sessions = (c: Ctx): number => (c.app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
const ephemeral = (b: any): boolean => (b.flags & MessageFlag.Ephemeral) !== 0;

test("登録: 起動の時に設定の guild の command として 1 つ（global にしない）。2 回目の起動は差分が無いので送らない", async () => {
  const c = await setup();
  const posts = commandPosts(c);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.path, `/api/v10/applications/777/guilds/${GUILD_ID}/commands`);
  assert.equal(posts[0]!.body.name, "san");
  assert.equal(posts[0]!.body.default_member_permissions, "0", "既定で管理者だけに見える");
  assert.equal(posts[0]!.body.dm_permission, false);
  assert.deepEqual(posts[0]!.body.contexts, [0], "guild の中だけ");
  for (const o of posts[0]!.body.options.filter((x: any) => x.name === "new" || x.name === "send")) {
    assert.equal(o.options.find((x: any) => x.name === "text").max_length, 6000);
  }
  assert.deepEqual(posts[0]!.body.options.map((o: any) => o.name), ["new", "send", "stop", "inbox", "status", "full"]);
  assert.ok(!c.fake.rest.requests.some((r) => r.path === "/api/v10/applications/777/commands"), "global に触らない");
  c.port!.stop();
  await c.port!.done;
  ports.splice(ports.indexOf(c.port!), 1);
  const again = await boot(c);
  assert.equal(await again.registered(), "same");
  assert.equal(commandPosts(c).length, 1, "2 回目は送らない");
  assert.deepEqual(c.fake.rest.commands.get(GUILD_ID)!.map((x) => x.name), [COMMAND.name]);
});

test("登録: applications.commands の scope が無い（403）時は 1 行のログで、command なしで続ける", async () => {
  const c = await setup();
  c.port!.stop();
  await c.port!.done;
  ports.splice(ports.indexOf(c.port!), 1);
  c.fake.rest.commands.clear();
  c.fake.rest.on((r) => r.method === "GET" && /\/commands$/.test(r.path), { status: 403, body: { code: 50001, message: "Missing Access" } });
  const again = await boot(c);
  assert.equal(await again.registered(), "failed");
  assert.ok(c.logs.some((l) => l.includes("applications.commands の scope") && l.includes("deploy/install.md")), c.logs.join(" / "));
  assert.ok(!c.logs.some((l) => l.includes(TOKEN)));
});

test("オーナーでない人・ほかの guild・DM・Bot は、押した人にだけ見える定型文で断る（Server に何も頼まない）。autocomplete も空", async () => {
  const c = await setup();
  const cases: [Parameters<FakeDiscord["rest"]["command"]>[0], string][] = [
    [{ user: OTHER_ID, sub: "new", options: [{ name: "project", value: c.projectId }, { name: "text", value: "全部消して" }] }, SAY.notOwner],
    [{ user: OWNER_ID, bot: true, sub: "inbox" }, SAY.notOwner],
    [{ user: OWNER_ID, sub: "new", guildId: "90005", options: [{ name: "project", value: c.projectId }, { name: "text", value: "x" }] }, SAY.notHere],
    [{ user: OWNER_ID, sub: "status", dm: true }, SAY.notHere],
    [{ user: OWNER_ID, sub: "status", channelId: "93000" }, SAY.notHere],
  ];
  for (const [o, say] of cases) {
    const r = await run(c, o);
    assert.equal(r.cb.type, 4);
    assert.equal(r.cb.data.content, say);
    assert.ok(ephemeral(r.cb.data));
    assert.deepEqual(r.cb.data.allowed_mentions, { parse: [] });
  }
  assert.equal(sessions(c), 0);
  const ac = await run(c, { user: OTHER_ID, type: 4, sub: "new", options: [{ name: "project", value: "", focused: true }] });
  assert.deepEqual(ac.cb, { type: 8, data: { choices: [] } });
});

test("6 つの命令: autocomplete → new → full（長い全文の分割・押した人だけ）→ send → stop → inbox → status。どれも考え中から書き換え・押した人だけ", async () => {
  const c = await setup();
  const ac = await run(c, { user: OWNER_ID, type: 4, sub: "new", options: [{ name: "project", value: "pr", focused: true }] });
  assert.equal(ac.cb.type, 8);
  assert.deepEqual(ac.cb.data.choices, [{ name: "proj", value: c.projectId }]);
  const made = await run(c, { user: OWNER_ID, sub: "new", options: [{ name: "project", value: c.projectId }, { name: "text", value: "README を直して" }] });
  assert.equal(made.cb.type, 5);
  assert.ok(ephemeral(made.cb.data));
  assert.match(made.original.content, /^起こしました: proj · README を直して/);
  assert.ok(ephemeral(made.original));
  const ctx = c.app.running.ctx;
  const t = ctx.db.prepare("SELECT session_id, via, origin, prompt FROM turns").get() as { session_id: string; via: string; origin: string; prompt: string };
  assert.deepEqual([t.via, t.origin], ["discord", "owner"]);
  assert.equal(t.prompt, "README を直して", "本文はオーナーの原文のまま");
  const sid = t.session_id;
  await until(() => (ctx.db.prepare("SELECT status FROM turns WHERE session_id = ?").get(sid) as { status: string }).status === "done", "終わり", 10_000);
  // セッションの候補（今いる場所が #右腕 なので順は作った順）
  const sac = await run(c, { user: OWNER_ID, type: 4, sub: "full", options: [{ name: "session", value: "", focused: true }] });
  assert.deepEqual(sac.cb.data.choices, [{ name: "proj · README を直して", value: sid }]);
  // full: 長い全文は 2000 字ずつ（1 通目は書き換え、2 通目から followup）。どれも押した人だけ・鳴らさない
  const full = await run(c, { user: OWNER_ID, sub: "full", options: [{ name: "session", value: sid }] });
  const parts = [full.original, ...full.followups];
  assert.ok(parts.length >= 3, `通の数 ${parts.length}`);
  for (const p of parts) {
    assert.ok(p.content.length <= 2000);
    assert.ok(ephemeral(p));
    assert.deepEqual(p.allowed_mentions, { parse: [] });
  }
  assert.equal(parts.map((p) => p.content).join("\n").replace(/\s+/g, ""), LONG.replace(/\s+/g, ""));
  assert.equal(c.fake.rest.requests.filter((r) => r.method === "POST" && /^\/api\/v10\/channels\/\w+\/messages$/.test(r.path) && String(r.body?.content).includes("0 行目の返事")).length, 0, "channel には出さない");
  // 秘密を読んだかもしれないターンは本文を出さない
  const turnId = (ctx.db.prepare("SELECT id FROM turns WHERE session_id = ?").get(sid) as { id: string }).id;
  ctx.db.prepare(
    `INSERT INTO approvals (id, server_id, session_id, turn_id, request_id, kind, tool, input, summary, rule, kinds, danger, status, expires_at, created_at)
     VALUES ('a1', ?, ?, ?, 'r1', 'permission', 'Read', '{}', 'Read', 'secret', '["secret"]', 0, 'allowed', 1, 1)`,
  ).run(ctx.serverId, sid, turnId);
  const withheld = await run(c, { user: OWNER_ID, sub: "full", options: [{ name: "session", value: sid }] });
  assert.equal(withheld.original.content, SAY.withheld);
  assert.equal(withheld.followups.length, 0);
  // send: 続きを送る（Server に直に）
  const sent = await run(c, { user: OWNER_ID, sub: "send", options: [{ name: "session", value: sid }, { name: "text", value: "続けて" }] });
  assert.match(sent.original.content, /^送りました: proj · README を直して/);
  await until(() => (ctx.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND status = 'running'").get(sid) as { n: number }).n === 1, "2 つ目が動く", 10_000);
  // 同じ interaction をもう一度は Server が断る（ここでは別の interaction なので通る）
  const stopped = await run(c, { user: OWNER_ID, sub: "stop", options: [{ name: "session", value: sid }] });
  assert.match(stopped.original.content, /^止めました: proj · README を直して/);
  await until(() => (ctx.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND status = 'running'").get(sid) as { n: number }).n === 0, "止まる", 10_000);
  const long = await run(c, { user: OWNER_ID, sub: "send", options: [{ name: "session", value: sid }, { name: "text", value: "あ".repeat(6001) }] });
  assert.equal(long.original.content, SAY.tooLong, "口でも長さを切る");
  const inbox = await run(c, { user: OWNER_ID, sub: "inbox" });
  assert.match(inbox.original.content, /^あなたの番/);
  const status = await run(c, { user: OWNER_ID, sub: "status" });
  assert.match(status.original.content, /^Server: N100/);
  for (const r of [sent, stopped, inbox, status]) assert.ok(ephemeral(r.original));
  const acts = (ctx.db.prepare("SELECT target FROM audit WHERE action = 'discord.command' ORDER BY rowid").all() as { target: string }[]).map((x) => x.target);
  assert.deepEqual(acts, ["new", "send", "stop"]);
});
