// 枠の状態（src/quota/state.ts）。一時 DB と偽の時計で、QuotaPolicy の 3 つの口を直に見る。
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createBus } from "../../src/core/bus.ts";
import { createCtx, ensureServer, type Ctx } from "../../src/core/store.ts";
import type { BusEvent } from "../../src/ports.ts";
import { QuotaState, type QuotaRuntime } from "../../src/quota/state.ts";
import type { Event } from "../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { openTmpDb, type TmpDb } from "../helpers/tmp-db.ts";

const MIN = 60_000;
const H = 60 * MIN;
const NOW = Date.UTC(2026, 11, 15, 7, 40);

let tmp: TmpDb | null = null;
afterEach(() => {
  tmp?.close();
  tmp = null;
});

function setup(runtimes: Record<string, QuotaRuntime> = { claude: { account: "main", quotaResetTime: true } }): { ctx: Ctx; clock: FakeClock; q: QuotaState; events: BusEvent[] } {
  tmp = openTmpDb();
  const clock = createFakeClock(NOW);
  const bus = createBus();
  const events: BusEvent[] = [];
  bus.on((e) => events.push(e));
  const ctx = createCtx(tmp.db, clock, bus, ensureServer(tmp.db, "test", NOW));
  return { ctx, clock, q: new QuotaState(ctx, runtimes), events };
}

function ev(status: "allowed" | "warning" | "rejected", window: string, resetsAt: number | null, raw: unknown = { status, window }): Extract<Event, { type: "quota" }> {
  return { type: "quota", status, window, resetsAt, raw };
}

function rows(ctx: Ctx): { account: string; window: string; status: string; resets_at: number | null; raw: string }[] {
  return ctx.db.prepare("SELECT account, window, status, resets_at, raw FROM quotas ORDER BY window").all() as never;
}

test("seen: 鍵は基盤・account・window。窓が 2 つなら 2 行で、blockedUntil は遅い方", () => {
  const { ctx, q, events } = setup();
  q.seen("claude", ev("rejected", "five_hour", NOW + H));
  q.seen("claude", ev("rejected", "seven_day", NOW + 3 * H));
  const r = rows(ctx);
  assert.equal(r.length, 2);
  assert.deepEqual(r.map((x) => [x.account, x.window, x.status]), [["main", "five_hour", "rejected"], ["main", "seven_day", "rejected"]]);
  assert.equal(q.blockedUntil("claude"), NOW + 3 * H);
  assert.deepEqual(events.filter((e) => e.type === "quota"), [
    { type: "quota", runtime: "claude", account: "main", window: "five_hour" },
    { type: "quota", runtime: "claude", account: "main", window: "seven_day" },
  ]);
});

test("seen: 同じ window は上書き。別の window の allowed は rejected を上書きしない", () => {
  const { ctx, clock, q } = setup();
  q.seen("claude", ev("rejected", "five_hour", NOW + H));
  q.seen("claude", ev("allowed", "seven_day", NOW + 48 * H));
  assert.equal(q.blockedUntil("claude"), NOW + H);
  assert.equal(rows(ctx).find((x) => x.window === "five_hour")!.status, "rejected");
  clock.advance(MIN);
  q.seen("claude", ev("allowed", "five_hour", NOW + 6 * H));
  assert.equal(q.blockedUntil("claude"), null);
  assert.equal(rows(ctx).length, 2);
});

test("seen: 生の形を raw に残す。台帳に無い状態は書かず、投げない", () => {
  const { ctx, q } = setup();
  q.seen("claude", ev("warning", "five_hour", NOW + H, { rateLimitType: "five_hour", extra: [1] }));
  assert.deepEqual(JSON.parse(rows(ctx)[0]!.raw), { rateLimitType: "five_hour", extra: [1] });
  q.seen("claude", { ...ev("rejected", "seven_day", NOW + H), status: "allowed_warning" as "warning" });
  assert.equal(rows(ctx).length, 1);
});

test("blockedUntil: 時刻を過ぎたら必ず null。別の基盤・別の account は塞がない", () => {
  const { clock, q } = setup({ claude: { account: "main", quotaResetTime: true }, fake: { account: "other", quotaResetTime: true } });
  q.seen("claude", ev("rejected", "five_hour", NOW + H));
  assert.equal(q.blockedUntil("claude"), NOW + H);
  assert.equal(q.blockedUntil("fake"), null);
  clock.advance(H - 1);
  assert.equal(q.blockedUntil("claude"), NOW + H);
  clock.advance(1);
  assert.equal(q.blockedUntil("claude"), null);
  clock.advance(5 * H);
  assert.equal(q.blockedUntil("claude"), null);
});

test("blockedUntil: resets_at の無い rejected では塞がない", () => {
  const { q } = setup();
  q.seen("claude", ev("rejected", "five_hour", null));
  assert.equal(q.blockedUntil("claude"), null);
});

test("onQuotaError: 解ける時刻 + 60 秒。ただし今 + 5 分より早くしない", () => {
  const { q } = setup();
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + H), { retryDueAt: NOW + H + MIN });
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + MIN), { retryDueAt: NOW + 5 * MIN });
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW - 10 * MIN), { retryDueAt: NOW + 5 * MIN });
});

test("onQuotaError: 24 時間以内に解ける物だけ。10 分より前に解けたはずの物・24 時間より先は fail", () => {
  const { q } = setup();
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + 24 * H), { retryDueAt: NOW + 24 * H + MIN });
  assert.equal(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + 24 * H + 1), "fail");
  assert.equal(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW - 10 * MIN - 1), "fail");
});

test("onQuotaError: やり直しは 3 回まで（attempt が 3 なら fail）", () => {
  const { q } = setup();
  assert.notEqual(q.onQuotaError({ id: "t1", attempt: 2 }, "claude", NOW + H), "fail");
  assert.equal(q.onQuotaError({ id: "t1", attempt: 3 }, "claude", NOW + H), "fail");
});

test("onQuotaError: Event に時刻が無ければ、10 分以内に見た rejected の行の最も遅い時刻。無ければ fail", () => {
  const { clock, q } = setup();
  assert.equal(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", null), "fail");
  q.seen("claude", ev("rejected", "five_hour", NOW + H));
  q.seen("claude", ev("rejected", "seven_day", NOW + 2 * H));
  q.seen("claude", ev("allowed", "opus", NOW + 9 * H));
  clock.advance(10 * MIN);
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", null), { retryDueAt: NOW + 2 * H + MIN });
  clock.advance(1);
  assert.equal(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", null), "fail");
});

test("onQuotaError: 時刻を出さない基盤（caps.quotaResetTime=false）は既定の待ち 30 分", () => {
  const { q } = setup({ codex: { account: "main", quotaResetTime: false } });
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "codex", null), { retryDueAt: NOW + 31 * MIN });
});

test("onQuotaError: 24 時間の判定は max(解ける時刻, blockedUntil)。別の窓が 24 時間より先まで rejected なら fail", () => {
  const { q } = setup();
  q.seen("claude", ev("rejected", "five_hour", NOW + 2 * H));
  q.seen("claude", ev("rejected", "seven_day", NOW + 10 * H));
  assert.deepEqual(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + 2 * H), { retryDueAt: NOW + 2 * H + MIN });
  q.seen("claude", ev("rejected", "seven_day", NOW + 100 * H));
  assert.equal(q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + 2 * H), "fail");
});

test("seen: 同じ window で rejected が続き時刻が無ければ前の時刻を残す。allowed が来たら消える", () => {
  const { ctx, clock, q } = setup();
  q.seen("claude", ev("rejected", "five_hour", NOW + H));
  clock.advance(MIN);
  q.seen("claude", ev("rejected", "five_hour", null));
  assert.equal(rows(ctx)[0]!.resets_at, NOW + H);
  assert.equal(q.blockedUntil("claude"), NOW + H);
  q.seen("claude", ev("allowed", "five_hour", null));
  assert.equal(rows(ctx)[0]!.resets_at, null);
  assert.equal(q.blockedUntil("claude"), null);
});

test("時刻（ms）の小数は丸めて台帳に書き、やり直しの時刻も整数で返す", () => {
  const { ctx, q } = setup();
  q.seen("claude", ev("rejected", "five_hour", NOW + H + 0.6));
  assert.equal(rows(ctx)[0]!.resets_at, NOW + H + 1);
  const r = q.onQuotaError({ id: "t1", attempt: 0 }, "claude", NOW + H + 0.4);
  assert.deepEqual(r, { retryDueAt: NOW + H + MIN });
});
