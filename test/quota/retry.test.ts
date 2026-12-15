// 枠待ちと自動のやり直し（src/quota/retry.ts と state.ts を core に繋いだ形。m1-core.md §6・§10 の #21）。
// 一時 DB + 偽の基盤 + 偽の時計。core（Sessions）には本物の QuotaState を渡し、Retrier が TurnControl を呼ぶ。
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createBus } from "../../src/core/bus.ts";
import { addProject, RETRY_TEXT, Sessions } from "../../src/core/sessions.ts";
import { createCtx, ensureServer, type ProjectRow, type TurnRow } from "../../src/core/store.ts";
import { newId } from "../../src/lib/id.ts";
import type { Bus } from "../../src/ports.ts";
import { Retrier } from "../../src/quota/retry.ts";
import { QuotaState } from "../../src/quota/state.ts";
import { FakeRuntime, type FakeScript, type FakeStep } from "../../src/runtime/fake.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { FakeGate, FakeScopes, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";
import { openTmpDb, type TmpDb } from "../helpers/tmp-db.ts";

const MIN = 60_000;
const H = 60 * MIN;
const NOW = Date.UTC(2026, 11, 15, 7, 40);

type Rig = {
  tmp: TmpDb; clock: FakeClock; bus: Bus; runtime: FakeRuntime; quota: QuotaState; core: Sessions; retrier: Retrier;
  project(name: string): ProjectRow;
  close(): void;
};

let rigs: Rig[] = [];
let tmps: TmpDb[] = [];
afterEach(() => {
  for (const r of rigs) r.close();
  for (const t of tmps) t.close();
  rigs = [];
  tmps = [];
});

// main.ts と同じ順に組む: QuotaState → Sessions（core）→ Retrier（core の TurnControl を呼ぶ）。
async function rig(script: FakeScript, from?: { tmp: TmpDb; clock: FakeClock }): Promise<Rig> {
  const tmp = from?.tmp ?? openTmpDb();
  if (!from) tmps.push(tmp);
  const clock = from?.clock ?? createFakeClock(NOW);
  const serverId = ensureServer(tmp.db, "test", NOW);
  const bus = createBus();
  const ctx = createCtx(tmp.db, clock, bus, serverId);
  const runtime = new FakeRuntime(script, clock);
  const quota = new QuotaState(ctx, { fake: { account: "main", quotaResetTime: runtime.caps.quotaResetTime } });
  const core = new Sessions({ ctx, bootId: newId("b", clock.now()), runtimes: [runtime], scopes: new FakeScopes(), gate: new FakeGate(ctx), quota, timezone: "Asia/Tokyo" });
  const retrier = new Retrier(ctx, core, bus);
  await core.start();
  retrier.start();
  const places = { home: join(tmp.dir, "home"), dataDir: join(tmp.dir, "data"), configDir: join(tmp.dir, "config") };
  mkdirSync(places.home, { recursive: true });
  const r: Rig = {
    tmp, clock, bus, runtime, quota, core, retrier,
    project(name) {
      const dir = join(tmp.dir, "work", name);
      mkdirSync(dir, { recursive: true });
      return addProject(ctx, { name, path: dir, runtime: "fake" }, places, WEB);
    },
    close() {
      retrier.close();
      core.close();
    },
  };
  rigs.push(r);
  return r;
}

// 上限に当たるターン: started → quota(rejected) → error(quota)。eventReset=false なら error に時刻を載せない。
function quotaTurn(conv: string, resetsAt: number, eventReset = true): FakeStep[] {
  return [
    { emit: { type: "started", conversationId: conv } },
    { emit: { type: "quota", status: "rejected", window: "five_hour", resetsAt, raw: { rateLimitType: "five_hour" } } },
    { emit: { type: "error", kind: "quota", message: "limit", ...(eventReset ? { resetsAt } : {}), raw: { terminal_reason: "five_hour_line_reached" } } },
  ];
}

function turnsOf(r: Rig, sessionId: string): TurnRow[] {
  return r.tmp.db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY created_at, rowid").all(sessionId) as TurnRow[];
}

function count(r: Rig, sql: string): number {
  return (r.tmp.db.prepare(sql).get() as { n: number }).n;
}

function h(r: Rig): Harness {
  return { db: r.tmp.db } as Harness;   // turnStatus に渡すだけ
}

test("R2: rejected(1 時間後) → error(quota) で quota_wait、notices は増えない。予約は解ける時刻 + 60 秒", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H)] });
  const { session, turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM notices"), 0);
  assert.equal(turnsOf(r, session.id)[0]!.retry_due_at, NOW + H + MIN);
  assert.equal(r.core.view(session.id).display, "quota_wait");
  assert.equal(r.quota.blockedUntil("fake"), NOW + H);
});

test("窓が 2 つ在れば quotas は 2 行で、blockedUntil は遅い方", async () => {
  const two: FakeStep[] = [
    { emit: { type: "started", conversationId: "c1" } },
    { emit: { type: "quota", status: "rejected", window: "five_hour", resetsAt: NOW + H, raw: {} } },
    { emit: { type: "quota", status: "rejected", window: "seven_day", resetsAt: NOW + 5 * H, raw: {} } },
    { emit: { type: "error", kind: "quota", message: "limit", resetsAt: NOW + 5 * H, raw: {} } },
  ];
  const r = await rig({ turns: [two] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM quotas"), 2);
  assert.equal(r.quota.blockedUntil("fake"), NOW + 5 * H);
});

test("解ける時刻 + 60 秒で、同じ conversationId・origin=retry のターンが 1 つ始まる", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H), okTurn("c1")] });
  const { session, turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  r.clock.advance(H + MIN - 1);
  await waitFor(() => true);
  assert.equal(turnsOf(r, session.id).length, 1);
  assert.equal(r.runtime.specs.length, 1);
  r.clock.advance(1);
  await waitFor(() => turnsOf(r, session.id)[1]?.status === "done", "やり直しのターンが done");
  const [old, next] = turnsOf(r, session.id);
  assert.equal(old!.status, "retried");
  assert.equal(next!.origin, "retry");
  assert.equal(next!.retry_of, old!.id);
  assert.equal(next!.attempt, 1);
  assert.equal(next!.prompt, RETRY_TEXT);
  assert.equal(r.runtime.specs.length, 2);
  assert.equal(r.runtime.specs[1]!.conversationId, "c1");
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM turns WHERE origin = 'retry'"), 1);
});

test("2 件在れば古い順に 1 件ずつ。2 件目は 1 件目のやり直しが終わってから 10 分後", async () => {
  const slow: FakeStep[] = [
    { emit: { type: "started", conversationId: "a" } },
    { emit: { type: "text", text: "作業中" } },
    { sleep: 2 * MIN },
    { emit: { type: "result", conversationId: "a", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, modelCalls: 1, durationMs: 1 } } },
  ];
  const r = await rig({ turns: [quotaTurn("a", NOW + H), quotaTurn("b", NOW + H), slow, okTurn("b")] });
  const s1 = r.core.createSession({ projectId: r.project("p1").id, text: "一つ目" }, WEB);
  const s2 = r.core.createSession({ projectId: r.project("p2").id, text: "二つ目" }, WEB);
  await waitFor(() => turnStatus(h(r), s1.turn!.id) === "quota_wait" && turnStatus(h(r), s2.turn!.id) === "quota_wait");
  r.clock.advance(H + MIN);
  await waitFor(() => r.tmp.db.prepare("SELECT 1 FROM lines WHERE body LIKE '%作業中%'").get() !== undefined, "1 件目のやり直しが走る");
  assert.equal(turnsOf(r, s1.session.id)[1]!.origin, "retry");
  assert.equal(turnStatus(h(r), s2.turn!.id), "quota_wait");   // 予約の時刻は来ているが、1 件目が生きている
  r.clock.advance(2 * MIN);
  await waitFor(() => turnsOf(r, s1.session.id)[1]!.status === "done", "1 件目のやり直しが done");
  const ended = turnsOf(r, s1.session.id)[1]!.ended_at!;
  assert.equal(ended, NOW + H + 3 * MIN);
  r.clock.advance(10 * MIN - 1);
  await waitFor(() => true);
  assert.equal(turnStatus(h(r), s2.turn!.id), "quota_wait");
  r.clock.advance(1);
  await waitFor(() => turnsOf(r, s2.session.id)[1]?.status === "done", "2 件目のやり直しが done");
  assert.equal(turnsOf(r, s2.session.id)[1]!.started_at, ended + 10 * MIN);
  assert.equal(r.runtime.specs[3]!.conversationId, "b");
});

test("3 回やり直しても上限なら failed で notices が 1 行", async () => {
  // n 回目のターンは T_n に始まり、R_n = T_n + 1h に解ける。次は R_n + 60 秒に放たれる（前のやり直しの終わりから 10 分は過ぎている）。
  const starts = [NOW];
  for (let i = 1; i <= 3; i++) starts.push(starts[i - 1]! + H + MIN);
  const r = await rig({ turns: starts.map((t, i) => quotaTurn("c1", t + H, i % 2 === 0)) });   // 時刻を Event に載せない回も混ぜる（直近の行を使う）
  const { session, turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  for (let i = 1; i <= 3; i++) {
    r.clock.advance(H + MIN);
    await waitFor(() => turnsOf(r, session.id).length === i + 1 && ["quota_wait", "failed"].includes(turnsOf(r, session.id)[i]!.status), `${i} 回目のやり直しが終わる`);
    assert.equal(turnsOf(r, session.id)[i]!.started_at, starts[i]);
    assert.equal(count(r, "SELECT COUNT(*) AS n FROM notices"), i === 3 ? 1 : 0);
  }
  const ts = turnsOf(r, session.id);
  assert.deepEqual(ts.map((t) => [t.status, t.attempt]), [["retried", 0], ["retried", 1], ["retried", 2], ["failed", 3]]);
  assert.equal(ts[3]!.error_kind, "quota");
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM notices WHERE kind = 'failed'"), 1);
  r.clock.advance(24 * H);
  await waitFor(() => true);
  assert.equal(turnsOf(r, session.id).length, 4);
});

test("Event に時刻が無くても 10 分以内の rejected の行が在ればその時刻を使う", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + 2 * H, false)] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  assert.equal(turnsOf(r, turn!.session_id)[0]!.retry_due_at, NOW + 2 * H + MIN);
});

test("Event にも直近の行にも時刻が無ければ failed（生の形を残す）", async () => {
  const noTime: FakeStep[] = [
    { emit: { type: "started", conversationId: "c1" } },
    { emit: { type: "error", kind: "quota", message: "limit", resetsAt: null, raw: { is_error: true, terminal_reason: "blocking_limit" } } },
  ];
  const r = await rig({ turns: [noTime] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "failed");
  const t = turnsOf(r, turn!.session_id)[0]!;
  assert.equal(t.error_kind, "quota");
  assert.deepEqual(JSON.parse(t.error_raw!), { is_error: true, terminal_reason: "blocking_limit" });
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM notices WHERE kind = 'failed'"), 1);
});

test("24 時間より先に解ける上限は最初から failed", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + 25 * H)] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "failed");
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM notices WHERE kind = 'failed'"), 1);
  assert.equal(r.retrier.next(), null);
});

test("kind=unknown（未知の形）は最初から failed で、生の形を記録し、やり直さない", async () => {
  const unknown: FakeStep[] = [
    { emit: { type: "started", conversationId: "c1" } },
    { emit: { type: "quota", status: "rejected", window: "five_hour", resetsAt: NOW + H, raw: {} } },
    { emit: { type: "error", kind: "unknown", message: "知らない終わり方", raw: { subtype: "error_max_budget_usd", is_error: true } } },
  ];
  const r = await rig({ turns: [unknown, okTurn("c1")] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "failed");
  const t = turnsOf(r, turn!.session_id)[0]!;
  assert.equal(t.error_kind, "unknown");
  assert.equal(t.retry_due_at, null);
  assert.deepEqual(JSON.parse(t.error_raw!), { subtype: "error_max_budget_usd", is_error: true });
  r.clock.advance(2 * H);
  await waitFor(() => true);
  assert.equal(count(r, "SELECT COUNT(*) AS n FROM turns"), 1);
});

for (const [name, cancel] of [
  ["［やり直さない］", (r: Rig, sid: string) => { r.core.cancelRetry(sid, WEB); }],
  ["［止める］", async (r: Rig, sid: string) => { await r.core.stopSession(sid, WEB); }],
  ["待ちの間の発言", (r: Rig, sid: string) => { r.core.send(sid, "別の話", WEB); }],
] as const) {
  test(`${name} で予約が消え、解ける時刻を過ぎてもやり直さない`, async () => {
    const r = await rig({ turns: [quotaTurn("c1", NOW + H), okTurn("c1")] });
    const { session, turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
    await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
    await cancel(r, session.id);
    assert.equal(turnStatus(h(r), turn!.id), "stopped");
    assert.equal(r.retrier.next(), null);
    r.clock.advance(2 * H);
    await waitFor(() => true);
    assert.equal(count(r, "SELECT COUNT(*) AS n FROM turns WHERE origin = 'retry'"), 0);
  });
}

test("塞がっている間の新しいターンは queued のまま積まれ、解けた時刻に始まる", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H), okTurn("c2")] });
  const first = r.core.createSession({ projectId: r.project("p1").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), first.turn!.id) === "quota_wait");
  const second = r.core.createSession({ projectId: r.project("p2").id, text: "別の頼み" }, WEB);
  await waitFor(() => true);
  assert.equal(turnStatus(h(r), second.turn!.id), "queued");
  r.clock.advance(H - 1);
  await waitFor(() => true);
  assert.equal(turnStatus(h(r), second.turn!.id), "queued");
  assert.equal(r.runtime.specs.length, 1);
  r.clock.advance(1);
  assert.equal(r.quota.blockedUntil("fake"), null);
  await waitFor(() => turnStatus(h(r), second.turn!.id) === "done", "積んだターンが done");
});

test("DB を開き直しても予約が残り、時刻が来ればやり直す", async () => {
  const r1 = await rig({ turns: [quotaTurn("c1", NOW + H)] });
  const { session, turn } = r1.core.createSession({ projectId: r1.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r1), turn!.id) === "quota_wait");
  r1.close();
  const r2 = await rig({ turns: [okTurn("c1")] }, { tmp: r1.tmp, clock: r1.clock });
  assert.equal(turnStatus(h(r2), turn!.id), "quota_wait");
  assert.equal(r2.retrier.next(), NOW + H + MIN);
  r2.clock.advance(H + MIN);
  await waitFor(() => turnsOf(r2, session.id)[1]?.status === "done", "起こし直した後のやり直しが done");
  assert.equal(r2.runtime.specs[0]!.conversationId, "c1");
  assert.equal(turnsOf(r2, session.id)[1]!.origin, "retry");
});

test("retry が投げても 0ms で回り続けず、10 分空けて試し直す", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H), okTurn("c1")] });
  const { session, turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) === "quota_wait");
  r.retrier.close();
  let calls = 0;
  const flaky = new Retrier(r.core.ctx, { retry: (id) => { calls++; if (calls === 1) throw new Error("書けない"); r.core.retry(id); } }, r.bus);
  flaky.start();
  rigs.push({ close: () => flaky.close() } as Rig);
  const err = console.error;
  console.error = () => {};
  try {
    r.clock.advance(H + MIN);
  } finally {
    console.error = err;
  }
  assert.equal(calls, 1);
  assert.equal(turnStatus(h(r), turn!.id), "quota_wait");
  assert.equal(flaky.next(), NOW + H + MIN + 10 * MIN);
  r.clock.advance(10 * MIN);
  await waitFor(() => turnsOf(r, session.id)[1]?.status === "done", "試し直したやり直しが done");
  assert.equal(calls, 2);
});

test("Event の時刻が小数（ms）でも crashed にならず quota_wait になる", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H + 0.5)] });
  const { turn } = r.core.createSession({ projectId: r.project("p").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), turn!.id) !== "running" && turnStatus(h(r), turn!.id) !== "queued");
  assert.equal(turnStatus(h(r), turn!.id), "quota_wait");
  assert.equal(turnsOf(r, turn!.session_id)[0]!.retry_due_at, NOW + H + MIN + 1);
});

test("retry が続けて失敗するターンは後ろに回し、次の予約を進める", async () => {
  const r = await rig({ turns: [quotaTurn("a", NOW + H), quotaTurn("b", NOW + H), okTurn("b")] });
  const s1 = r.core.createSession({ projectId: r.project("p1").id, text: "一つ目" }, WEB);
  const s2 = r.core.createSession({ projectId: r.project("p2").id, text: "二つ目" }, WEB);
  await waitFor(() => turnStatus(h(r), s1.turn!.id) === "quota_wait" && turnStatus(h(r), s2.turn!.id) === "quota_wait");
  r.retrier.close();
  const tried: string[] = [];
  const flaky = new Retrier(r.core.ctx, { retry: (id) => { tried.push(id); if (id === s1.turn!.id) throw new Error("書けない"); r.core.retry(id); } }, r.bus);
  flaky.start();
  rigs.push({ close: () => flaky.close() } as Rig);
  const err = console.error;
  console.error = () => {};
  try {
    r.clock.advance(H + MIN);
    r.clock.advance(10 * MIN);
  } finally {
    console.error = err;
  }
  assert.deepEqual(tried, [s1.turn!.id, s2.turn!.id]);
  await waitFor(() => turnsOf(r, s2.session.id)[1]?.status === "done", "2 件目のやり直しが done");
  assert.equal(turnsOf(r, s2.session.id)[1]!.started_at, NOW + H + 11 * MIN);
  assert.equal(turnStatus(h(r), s1.turn!.id), "quota_wait");
});

test("再起動の時に期限の過ぎた予約が複数在れば、1 件 → 10 分 → 次", async () => {
  const r1 = await rig({ turns: [quotaTurn("a", NOW + H), quotaTurn("b", NOW + H)] });
  const s1 = r1.core.createSession({ projectId: r1.project("p1").id, text: "一つ目" }, WEB);
  const s2 = r1.core.createSession({ projectId: r1.project("p2").id, text: "二つ目" }, WEB);
  await waitFor(() => turnStatus(h(r1), s1.turn!.id) === "quota_wait" && turnStatus(h(r1), s2.turn!.id) === "quota_wait");
  r1.close();
  r1.clock.advance(3 * H);   // 止まっている間に両方の期限が過ぎる
  const r2 = await rig({ turns: [okTurn("a"), okTurn("b")] }, { tmp: r1.tmp, clock: r1.clock });
  const at = NOW + 3 * H;
  r2.clock.advance(0);
  await waitFor(() => turnsOf(r2, s1.session.id)[1]?.status === "done", "1 件目が done");
  assert.equal(turnsOf(r2, s1.session.id)[1]!.started_at, at);
  assert.equal(turnStatus(h(r2), s2.turn!.id), "quota_wait");
  r2.clock.advance(10 * MIN - 1);
  await waitFor(() => true);
  assert.equal(turnStatus(h(r2), s2.turn!.id), "quota_wait");
  r2.clock.advance(1);
  await waitFor(() => turnsOf(r2, s2.session.id)[1]?.status === "done", "2 件目が done");
  assert.equal(turnsOf(r2, s2.session.id)[1]!.started_at, at + 10 * MIN);
});

test("close() の後に偽の時計にタイマーが残らない", async () => {
  const r = await rig({ turns: [quotaTurn("c1", NOW + H), okTurn("c2")] });
  const first = r.core.createSession({ projectId: r.project("p1").id, text: "やって" }, WEB);
  await waitFor(() => turnStatus(h(r), first.turn!.id) === "quota_wait");
  r.core.createSession({ projectId: r.project("p2").id, text: "積む" }, WEB);   // 順番待ちのタイマー（塞がりの解ける時刻）
  await waitFor(() => true);
  assert.equal(r.clock.pending(), 2);   // やり直しの予約 + 順番待ち
  r.retrier.close();
  assert.equal(r.clock.pending(), 1);
  r.core.close();
  assert.equal(r.clock.pending(), 0);
});
