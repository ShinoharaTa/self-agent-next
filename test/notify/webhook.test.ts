import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { createBus } from "../../src/core/bus.ts";
import { createNotice } from "../../src/core/notices.ts";
import { addProject, Sessions } from "../../src/core/sessions.ts";
import { createCtx, ensureServer, type Ctx } from "../../src/core/store.ts";
import { CONTENT_MAX, formatContent, SEND_TIMEOUT_MS, startWebhook, type Webhook } from "../../src/notify/webhook.ts";
import type { BusEvent } from "../../src/ports.ts";
import { FakeRuntime, type FakeScript, type FakeStep } from "../../src/runtime/fake.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { FakeGate, FakeQuota, FakeScopes, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";
import { openTmpDb, type TmpDb } from "../helpers/tmp-db.ts";

// 偽の URL（本物のネットワークには出ない。fetch を差し替える）
const URL_ = "https://hooks.invalid/api/webhooks/secret-token-xyz";

type Sent = { url: string; body: { content: string; allowed_mentions?: unknown }; redirect?: RequestInit["redirect"] };
type Env = { tmp: TmpDb; ctx: Ctx; clock: FakeClock; events: BusEvent[]; core: Sessions; quota: FakeQuota; hook: Webhook; sent: Sent[]; projectId: string };

let env: Env | undefined;
afterEach(() => {
  env?.hook.stop();
  env?.core.close();
  env?.tmp.close();
  env = undefined;
});

// fetch の答え方: 返す Response、投げる、または答えない（時間切れを見る）
type Reply = () => Promise<Response>;
const ok: Reply = async () => new Response(null, { status: 204 });

function setup(script: FakeScript, reply: Reply = ok, url = URL_): Env {
  const tmp = openTmpDb();
  const clock = createFakeClock(Date.UTC(2026, 11, 15, 7, 40));
  const serverId = ensureServer(tmp.db, "test", clock.now());
  const bus = createBus();
  const events: BusEvent[] = [];
  bus.on((e) => events.push(e));
  const ctx = createCtx(tmp.db, clock, bus, serverId);
  const sent: Sent[] = [];
  const fakeFetch = (async (u: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(u), body: JSON.parse(String(init?.body)), redirect: init?.redirect });
    return reply();
  }) as typeof fetch;
  const hook = startWebhook({ ctx, bus, url, fetch: fakeFetch });
  const quota = new FakeQuota();
  const core = new Sessions({ ctx, bootId: "b-1", runtimes: [new FakeRuntime(script, clock)], scopes: new FakeScopes(), gate: new FakeGate(ctx), quota, timezone: "Asia/Tokyo" });
  const dir = join(tmp.dir, "work", "proj");
  mkdirSync(dir, { recursive: true });
  const home = join(tmp.dir, "home");
  mkdirSync(home, { recursive: true });
  const project = addProject(ctx, { name: "proj", path: dir, runtime: "fake" }, { home, dataDir: join(tmp.dir, "data"), configDir: join(tmp.dir, "config") }, WEB);
  env = { tmp, ctx, clock, events, core, quota, hook, sent, projectId: project.id };
  return env;
}

// turnStatus は Harness の db だけを使う
const status = (e: Env, turnId: string) => turnStatus({ db: e.tmp.db } as Harness, turnId);
const row = (e: Env, id: string) => ({ ...e.tmp.db.prepare("SELECT sent_at, send_error FROM notices WHERE id = ?").get(id) }) as { sent_at: number | null; send_error: string | null };

function quiet(t: TestContext): string[] {
  const logs: string[] = [];
  for (const m of ["error", "log", "warn", "info"] as const) t.mock.method(console, m, (...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  return logs;
}

test("notices に行が入ると 1 回だけ送り、sent_at が残る。同じ dedupe_key では 2 度送らない", async () => {
  const e = setup({ turns: [okTurn("c1")] });
  const id = createNotice(e.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:2026-12-15", body: "test の Claude のサインインが 2026-12-21 に切れます（あと 6 日）" })!;
  assert.equal(createNotice(e.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:2026-12-15", body: "もう一度" }), null);
  await e.hook.idle();
  assert.equal(e.sent.length, 1);
  assert.equal(e.sent[0]!.url, URL_);
  assert.equal(e.sent[0]!.body.content, "[test] サインインの期限: test の Claude のサインインが 2026-12-21 に切れます（あと 6 日）");
  assert.deepEqual(e.sent[0]!.body.allowed_mentions, { parse: [] });
  assert.deepEqual(Object.keys(e.sent[0]!.body), ["content", "allowed_mentions"]);
  assert.equal(e.sent[0]!.redirect, "error");
  assert.deepEqual(row(e, id), { sent_at: e.clock.now(), send_error: null });
  // 同じ notice.created がもう一度流れても送らない
  e.ctx.emit({ type: "notice.created", noticeId: id });
  await e.hook.idle();
  assert.equal(e.sent.length, 1);
});

test("ターンの終わり（done）で 1 回送る。本文は種類・Server の名前・セッションの題だけで、返事の文を載せない", async () => {
  const e = setup({ turns: [okTurn("c1", "ひみつの返事 /home/user/secret")] });
  const { session, turn } = e.core.createSession({ projectId: e.projectId, title: "題の例", text: "発言の中身" }, WEB);
  await waitFor(() => status(e, turn!.id) === "done");
  await waitFor(() => e.sent.length === 1, "送り");
  await e.hook.idle();
  assert.equal(e.sent[0]!.body.content, "[test] 完了: 題の例");
  assert.ok(!e.sent[0]!.body.content.includes("ひみつ"));
  assert.ok(!e.sent[0]!.body.content.includes(session.id));
});

test("running・queued・quota_wait への変化では送らない（T2）", async () => {
  const hang: FakeStep[] = [{ emit: { type: "started", conversationId: "c1" } }, { hang: true }];
  const quotaErr: FakeStep[] = [{ emit: { type: "started", conversationId: "c2" } }, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }];
  const e = setup({ turns: [hang, quotaErr] });
  const a = e.core.createSession({ projectId: e.projectId, text: "a" }, WEB);
  await waitFor(() => status(e, a.turn!.id) === "running");
  const b = e.core.createSession({ projectId: e.projectId, text: "b" }, WEB);
  assert.equal(status(e, b.turn!.id), "queued");
  e.quota.onError = { retryDueAt: e.clock.now() + 3_600_000 };
  await e.core.stopSession(a.session.id, WEB);
  await waitFor(() => status(e, b.turn!.id) === "quota_wait");
  await e.hook.idle();
  assert.equal(e.sent.length, 0);
  assert.equal(e.events.filter((x) => x.type === "notice.created").length, 0);
});

test("送り先が 500 を返しても core は動き続け、send_error が残る。URL はログに出ない", async (t) => {
  const logs = quiet(t);
  const e = setup({ turns: [okTurn("c1"), okTurn("c2")] }, async () => new Response("no", { status: 500 }));
  const { session, turn } = e.core.createSession({ projectId: e.projectId, text: "a" }, WEB);
  await waitFor(() => status(e, turn!.id) === "done");
  await waitFor(() => e.sent.length === 1, "送り");
  await e.hook.idle();
  const n = e.tmp.db.prepare("SELECT id FROM notices WHERE turn_id = ?").get(turn!.id) as { id: string };
  assert.deepEqual(row(e, n.id), { sent_at: null, send_error: "http 500" });
  // 次の発言も通る
  const next = e.core.send(session.id, "b", WEB);
  await waitFor(() => status(e, next.id) === "done");
  await e.hook.idle();
  const all = logs.join("\n");
  assert.ok(all.includes("http 500"));
  for (const bad of [URL_, "hooks.invalid", "secret-token", n.id, session.id]) assert.ok(!all.includes(bad), `ログに ${bad} が出た`);
});

test("繋がらない（fetch が投げる）ときも core は動き、例外の文の URL はログにも send_error にも出ない", async (t) => {
  const logs = quiet(t);
  const e = setup({ turns: [okTurn("c1")] }, async () => { throw new TypeError(`fetch failed: getaddrinfo ENOTFOUND ${URL_}`); });
  const { turn } = e.core.createSession({ projectId: e.projectId, text: "a" }, WEB);
  await waitFor(() => status(e, turn!.id) === "done");
  await waitFor(() => e.sent.length === 1, "送り");
  await e.hook.idle();
  const n = e.tmp.db.prepare("SELECT id FROM notices WHERE turn_id = ?").get(turn!.id) as { id: string };
  assert.deepEqual(row(e, n.id), { sent_at: null, send_error: "network" });
  assert.ok(!logs.join("\n").includes("hooks.invalid"));
});

test("答えが来なければ 5 秒（偽の時計）で諦め、send_error=timeout。再試行しない", async (t) => {
  quiet(t);
  let signal: AbortSignal | undefined;
  const tmpFetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>((_res, rej) => signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  }) as typeof fetch;
  const e = setup({ turns: [okTurn("c1")] });
  e.hook.stop();
  const bus = createBus();
  const ctx = createCtx(e.tmp.db, e.clock, bus, e.ctx.serverId);
  const hook = startWebhook({ ctx, bus, url: URL_, fetch: tmpFetch });
  const id = createNotice(ctx, { kind: "signin_expiry", dedupeKey: "signin:fake:x", body: "b" })!;
  await waitFor(() => signal !== undefined, "送り");
  e.clock.advance(SEND_TIMEOUT_MS - 1);
  await new Promise((r) => setImmediate(r));
  assert.equal(row(e, id).send_error, null);
  e.clock.advance(1);
  await hook.idle();
  assert.deepEqual(row(e, id), { sent_at: null, send_error: "timeout" });
  assert.equal(e.clock.pending(), 0);
  hook.stop();
});

test("webhook_url が空なら送らない", async () => {
  const e = setup({ turns: [okTurn("c1")] }, ok, "");
  createNotice(e.ctx, { kind: "signin_expiry", dedupeKey: "signin:fake:y", body: "b" });
  await e.hook.idle();
  await new Promise((r) => setImmediate(r));
  assert.equal(e.sent.length, 0);
});

test("1 行・200 字まで（改行を畳む）", () => {
  const c = formatContent({ kind: "failed", server: "srv", title: "一行目\n二行目" + "あ".repeat(300), body: "x" });
  assert.equal(c.length, CONTENT_MAX);
  assert.ok(!c.includes("\n"));
  assert.ok(c.startsWith("[srv] 失敗: 一行目 二行目"));
  assert.ok(c.endsWith("…"));
});

test("題に @everyone が在っても、メンションは鳴らさない（allowed_mentions が空）", async () => {
  const e = setup({ turns: [okTurn("c1")] });
  const { turn } = e.core.createSession({ projectId: e.projectId, title: "@everyone 見て" }, WEB);
  assert.equal(turn, null);
  const s = e.tmp.db.prepare("SELECT id FROM sessions").get() as { id: string };
  createNotice(e.ctx, { kind: "question", sessionId: s.id, dedupeKey: "q:1", body: "b" });
  await waitFor(() => e.sent.length === 1, "送り");
  await e.hook.idle();
  assert.equal(e.sent[0]!.body.content, "[test] 質問: @everyone 見て");
  assert.deepEqual(e.sent[0]!.body.allowed_mentions, { parse: [] });
});

test("approval・question・interrupted の知らせでも 1 回ずつ送る。同時の 2 件も 1 回ずつ", async () => {
  const e = setup({ turns: [okTurn("c1")] });
  e.core.createSession({ projectId: e.projectId, title: "題" }, WEB);
  const s = e.tmp.db.prepare("SELECT id FROM sessions").get() as { id: string };
  for (const kind of ["approval", "question", "interrupted"] as const) {
    createNotice(e.ctx, { kind, sessionId: s.id, dedupeKey: `k:${kind}`, body: "中身" });
  }
  await waitFor(() => e.sent.length === 3, "送り");
  await e.hook.idle();
  assert.deepEqual(e.sent.map((x) => x.body.content).sort(), ["[test] 中断: 題", "[test] 承認待ち: 題", "[test] 質問: 題"].sort());
  const rows = e.tmp.db.prepare("SELECT sent_at FROM notices").all() as { sent_at: number | null }[];
  assert.ok(rows.every((r) => r.sent_at !== null));
});

test("起動前に在った未送信の行は送らない", async () => {
  const e = setup({ turns: [okTurn("c1")] });
  e.hook.stop();
  const before = createCtx(e.tmp.db, e.clock, createBus(), e.ctx.serverId);
  createNotice(before, { kind: "signin_expiry", dedupeKey: "old", body: "前の起動" });
  const bus = createBus();
  const ctx = createCtx(e.tmp.db, e.clock, bus, e.ctx.serverId);
  const sent: string[] = [];
  const hook = startWebhook({ ctx, bus, url: URL_, fetch: (async (_u: string | URL | Request, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body)).content); return new Response(null, { status: 204 }); }) as typeof fetch });
  createNotice(ctx, { kind: "signin_expiry", dedupeKey: "new", body: "今の起動" });
  await waitFor(() => sent.length === 1, "送り");
  await hook.idle();
  assert.deepEqual(sent, ["[test] サインインの期限: 今の起動"]);
  hook.stop();
});

test("stop は送っている最中の物も止め、send_error=stopped。以後は送らない", async (t) => {
  quiet(t);
  let calls = 0;
  const hanging = (async (_u: string | URL | Request, init?: RequestInit) => {
    calls++;
    return new Promise<Response>((_res, rej) => init!.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  }) as typeof fetch;
  const e = setup({ turns: [okTurn("c1")] });
  e.hook.stop();
  const bus = createBus();
  const ctx = createCtx(e.tmp.db, e.clock, bus, e.ctx.serverId);
  const hook = startWebhook({ ctx, bus, url: URL_, fetch: hanging });
  const id = createNotice(ctx, { kind: "signin_expiry", dedupeKey: "s1", body: "b" })!;
  await waitFor(() => calls === 1, "送り");
  hook.stop();
  await hook.idle();
  assert.deepEqual(row(e, id), { sent_at: null, send_error: "stopped" });
  createNotice(ctx, { kind: "signin_expiry", dedupeKey: "s2", body: "b" });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  assert.equal(e.clock.pending(), 0);
});

test("D11: Discord の口が有効な間（discord_enabled = 1）は送らない（send_error に discord_on）。止め手（off）の間は今までどおり送る", async () => {
  const e = setup({ turns: [okTurn("c1")] });
  e.tmp.db.prepare("UPDATE servers SET discord_enabled = 1").run();
  const on = createNotice(e.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:on", body: "サインインの期限" })!;
  await e.hook.idle();
  assert.equal(e.sent.length, 0);
  assert.deepEqual(row(e, on), { sent_at: null, send_error: "discord_on" });
  e.tmp.db.prepare("UPDATE servers SET discord_enabled = 0").run();
  const off = createNotice(e.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:off", body: "サインインの期限" })!;
  await e.hook.idle();
  assert.equal(e.sent.length, 1, "off の知らせだけ送る（on の間の知らせは送り直さない）");
  assert.equal(row(e, off).sent_at, e.clock.now());
});
