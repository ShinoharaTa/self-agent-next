// 口の側の毎朝の記録と、口が落ちていた間の知らせ（D11。docs/design/discord.md §6 の 1・§8 の D11・親の issue の宿題）。偽の Discord・一時の Server。
// 記録は #右腕 に 1 回だけ・鳴らさない（口を上げ直しても 2 回出さない）。口が止まっていた間に出来た PIN・上限・誤りの知らせは、繋いだ後に #右腕 へ
// （1 行に 1 回だけ鳴らす・上げ直しても出し直さない・多い時は新しい方から 5 件と残りの数）。id は明らかな偽物
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setDiscordEnabled } from "../../src/core/discord-flag.ts";
import { createNotice } from "../../src/core/notices.ts";
import { startPort, type Port } from "../../src/discord/main.ts";
import { HAND_NAME } from "../../src/discord/places.ts";
import { MessageFlag } from "../../src/discord/types.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { peerByHeader, startApp, until, type App } from "../http/app.ts";
import { FakeDiscord } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";
const OWNER_ID = "90001";
const GUILD_ID = "90004";

type Ctx = { app: App; fake: FakeDiscord; logs: string[]; settings: string };
let cur: Ctx | null = null;
const ports: Port[] = [];

afterEach(async () => {
  await stopPorts();
  if (!cur) return;
  await cur.fake.close();
  await cur.app.close();
  cur = null;
});

async function stopPorts(): Promise<void> {
  for (const p of ports.splice(0)) {
    p.stop();
    await p.done;
  }
}

const mode = { port: false };
async function peer(sock: Socket): Promise<PeerOrigin> {
  const p = await peerByHeader(sock);
  return p.kind === "outside" && mode.port ? { kind: "door", via: "discord", unit: "self-agent-next-discord.service" } : p;
}

async function setup(turns: FakeStep[][] = []): Promise<Ctx> {
  mode.port = false;
  const app = await startApp({ turns }, { clock: "real", boot: { peer }, config: { server_name: "N100", discord: { owner_user_id: OWNER_ID, guild_id: GUILD_ID } } });
  const fake = await FakeDiscord.start();
  setDiscordEnabled(app.running.ctx, true, { via: "cli", deviceId: null });
  mode.port = true;
  const settings = join(app.tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  cur = { app, fake, logs: [], settings };
  return cur;
}

async function boot(c: Ctx): Promise<Port> {
  const n = c.logs.filter((l) => l.includes("読み始めた")).length;
  const p = await startPort({
    env: { ...c.app.env, SAN_DISCORD_CONFIG: c.settings, SAN_DISCORD_API: c.fake.apiBase },
    log: (l) => c.logs.push(l),
    progress: { batchMs: 200, retryBaseMs: 20, sseRetryBaseMs: 20 },
    cards: { retryBaseMs: 20 },
    hand: { pollWaitMs: 200, retryBaseMs: 20 },
    daily: { pollMs: 100, retryBaseMs: 20 },
  });
  ports.push(p);
  await until(() => c.logs.filter((l) => l.includes("読み始めた")).length > n, "読み始め", 10_000).catch((e) => { throw new Error(`${e.message}: ${c.logs.join(" / ")}`); });
  return p;
}

const handChannel = (c: Ctx): string => [...c.fake.rest.channels.values()].find((x) => x.name === HAND_NAME)!.id;
const handPosts = (c: Ctx) => c.fake.rest.requests.filter((r) => r.method === "POST" && r.path === `/api/v10/channels/${handChannel(c)}/messages` && (r.status ?? 200) < 300);

test("毎朝の記録: 口が落ちていた間に作った記録を、繋いだ後に #右腕 に 1 回だけ（鳴らさない・上げ直しても 2 回出さない）", async () => {
  const c = await setup();
  const ctx = c.app.running.ctx;
  const zero = { sessions: 0, sessions_new: 0, turns: 0, ends: { done: 0, failed: 0, interrupted: 0, stopped: 0, quota_wait: 0 }, classifier: { push: 0, merge: 0, outside: 0, denied: 0 },
    cards: { total: 0, questions: 0, allowed: 0, denied: 0, expired: 0, cancelled: 0, pending: 0, allowed_by: { discord: 0, cli: 0, other: 0 }, denied_by: { discord: 0, cli: 0, other: 0 } },
    pin: { wrong: 0, locked: 0 }, hand: { follow_sends: 0, limits: 0, reports_dropped: 0 } };
  const to = Date.UTC(2026, 11, 18, 23, 0);
  ctx.db.prepare("INSERT INTO daily_reports (server_id, date, from_at, to_at, body, created_at) VALUES (?, '2026-12-19', ?, ?, ?, ?)")
    .run(ctx.serverId, to - 24 * 60 * 60_000, to, JSON.stringify(zero), Date.now());
  await boot(c);
  await until(() => handPosts(c).some((r) => String(r.body.content).startsWith("【毎朝の記録】")), "記録", 10_000);
  const daily = handPosts(c).filter((r) => String(r.body.content).startsWith("【毎朝の記録】"));
  assert.equal(daily.length, 1);
  assert.equal(daily[0]!.body.content, "【毎朝の記録】12/18 08:00 〜 12/19 08:00（Asia/Tokyo）\n動きなし");
  assert.ok(!String(daily[0]!.body.content).includes("<@"));
  assert.deepEqual(daily[0]!.body.allowed_mentions, { parse: [] });
  assert.notEqual(daily[0]!.body.flags & MessageFlag.SuppressNotifications, 0, "鳴らさない");
  assert.ok((ctx.db.prepare("SELECT posted_at FROM daily_reports").get() as { posted_at: number | null }).posted_at !== null);
  await stopPorts();
  await boot(c);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(handPosts(c).filter((r) => String(r.body.content).startsWith("【毎朝の記録】")).length, 1, "上げ直しても 2 回出さない");
});

test("口が止まっていた間の知らせ（PIN・右腕の上限）は、繋いだ後に #右腕 へ 1 行ずつ（1 行に 1 回だけ鳴らす）。上げ直しても出し直さない。多い時は 5 件と残りの数", async () => {
  const c = await setup();
  const ctx = c.app.running.ctx;
  createNotice(ctx, { kind: "pin", dedupeKey: "pin:test:1", body: "PIN が 3 回違ったのでカードを閉じた" });
  createNotice(ctx, { kind: "hand", dedupeKey: "hand:test:1", body: "右腕の送りが 1 時間 20 回の上限に当たった" });
  await boot(c);
  await until(() => handPosts(c).filter((r) => /PIN が 3 回|上限に当たった/.test(String(r.body.content))).length === 2, "2 つの知らせ", 10_000);
  for (const r of handPosts(c).filter((x) => /PIN が 3 回|上限に当たった/.test(String(x.body.content)))) {
    const s = String(r.body.content);
    assert.ok(s.startsWith(`<@${OWNER_ID}> `), s);
    assert.equal(s.split(`<@${OWNER_ID}>`).length - 1, 1, "1 行に 1 回");
    assert.deepEqual(r.body.allowed_mentions, { parse: [], users: [OWNER_ID] });
  }
  await stopPorts();
  for (let i = 0; i < 7; i++) {
    const id = createNotice(ctx, { kind: "pin", dedupeKey: `pin:test:many:${i}`, body: `PIN の知らせ ${i}` })!;
    ctx.db.prepare("UPDATE notices SET created_at = ? WHERE id = ?").run(Date.now() - 60_000 + i * 1000, id);   // 作った順を時刻で分ける
  }
  const before = handPosts(c).length;
  await boot(c);
  await until(() => handPosts(c).some((r) => String(r.body.content).includes("ほか 2 件は san inbox で")), "残りの数", 10_000);
  await new Promise((r) => setTimeout(r, 300));
  const after = handPosts(c).slice(before).map((r) => String(r.body.content));
  assert.equal(after.filter((s) => s.includes("PIN の知らせ")).length, 5, after.join("\n"));
  assert.ok(!after.some((s) => /PIN が 3 回|上限に当たった/.test(s)), "出した物は出し直さない");
  assert.ok(after.some((s) => s.includes("PIN の知らせ 6")), "新しい方から");
});

test("口が止まっていた間の、CLI で頼んだターンの終わり・サインインの期限・答えの無い承認待ちは、繋いだ後に #右腕 へ（鳴らす・本文は出さない・カードは 1 枚だけ）。上げ直しても重ねない", async () => {
  const done: FakeStep[] = [{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "text", text: "ひみつの返事の本文" } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }];
  const ask: FakeStep[] = [
    { emit: { type: "started", conversationId: "c2" } },
    { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "gh release delete v0.1.0 --yes" } } },
    { waitAnswer: "r1", allow: [{ emit: { type: "result", conversationId: "c2", usage: USAGE } }], deny: [{ emit: { type: "result", conversationId: "c2", usage: USAGE } }] },
  ];
  const c = await setup([done, ask]);
  const ctx = c.app.running.ctx;
  mode.port = false;
  const dir = join(c.app.workDir, "proj");
  mkdirSync(dir, { recursive: true });
  const p = (await c.app.call("POST", "/api/projects", { via: "socket", body: { name: "proj", path: dir } })).json.id as string;
  const s1 = (await c.app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p, text: "README を直して" } })).json.session.id as string;
  await until(() => (ctx.db.prepare("SELECT COUNT(*) AS n FROM notices WHERE kind = 'done' AND session_id = ?").get(s1) as { n: number }).n === 1, "終わり", 10_000);
  await c.app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p, text: "古い release を消して" } });
  await until(() => (ctx.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as { n: number }).n === 1, "承認待ち", 10_000);
  createNotice(ctx, { kind: "signin_expiry", dedupeKey: "signin:test:1", body: "N100 の Claude のサインインが 2026-12-25 に切れます（あと 6 日）" });
  mode.port = true;
  await boot(c);
  const doneLine = (r: { body: { content: unknown } }) => String(r.body.content).includes("終わった: proj · README を直して");
  const signin = (r: { body: { content: unknown } }) => String(r.body.content).includes("サインインが 2026-12-25 に切れます");
  const card = (r: { body: { content: unknown } }) => String(r.body.content).includes("【承認】");
  await until(() => handPosts(c).some(doneLine) && handPosts(c).some(signin) && handPosts(c).some(card), "3 つ", 10_000);
  for (const r of handPosts(c).filter((x) => doneLine(x) || signin(x))) {
    assert.ok(String(r.body.content).startsWith(`<@${OWNER_ID}> `), String(r.body.content));
    assert.deepEqual(r.body.allowed_mentions, { parse: [], users: [OWNER_ID] });
  }
  assert.ok(!handPosts(c).some((r) => String(r.body.content).includes("ひみつの返事")), "返事の本文は出さない");
  await stopPorts();
  await boot(c);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(handPosts(c).filter(doneLine).length, 1);
  assert.equal(handPosts(c).filter(signin).length, 1);
  assert.equal(handPosts(c).filter(card).length, 1, "カードは繋ぎ直しで出し直さない（口の DB に在る）");
});
