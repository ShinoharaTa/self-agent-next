// 枠の状態（docs/design/m1-core.md §6。ports.ts の QuotaPolicy）。quota の Event ごとに quotas の行を upsert し、
// 塞がっているか・上限で止まったターンを待たせるか（いつやり直すか）を決める。ターンの状態は書かない（core が書く）。
import type { Ctx } from "../core/store.ts";
import type { QuotaPolicy } from "../ports.ts";
import type { Event, RuntimeId } from "../runtime/types.ts";

const MIN = 60_000;
export const RECENT_MS = 10 * MIN;          // Event に時刻が無いとき、この間に見た rejected の行の時刻を使う。過ぎた時刻もこの幅までは待ちに入れる
export const HORIZON_MS = 24 * 60 * MIN;    // これより先に解ける物は自動にしない
export const MAX_ATTEMPT = 3;               // やり直しは 3 回まで（attempt < 3 で待ちに入れる）
export const SLACK_MS = MIN;                // 解けた直後の余裕（解ける時刻 + 60 秒）
export const MIN_WAIT_MS = 5 * MIN;         // 待ちは最短でも 5 分
export const DEFAULT_WAIT_MS = 30 * MIN;    // 解ける時刻を出さない基盤（caps.quotaResetTime=false）の既定の待ち

// 基盤ごとの印（組み立てのときに受け取る）。account は設定の accounts.<基盤>、quotaResetTime は Runtime.caps の値。
export type QuotaRuntime = { account: string; quotaResetTime: boolean };

type QuotaEvent = Extract<Event, { type: "quota" }>;
const STATUSES = ["allowed", "warning", "rejected"];

export class QuotaState implements QuotaPolicy {
  readonly #ctx: Ctx;
  readonly #runtimes: Record<string, QuotaRuntime>;

  constructor(ctx: Ctx, runtimes: Record<string, QuotaRuntime>) {
    this.#ctx = ctx;
    this.#runtimes = runtimes;
  }

  // 知らない基盤は account が ''、時刻を出す基盤として扱う（時刻が取れなければ failed に倒れる）。
  #rt(runtime: RuntimeId): QuotaRuntime {
    return this.#runtimes[runtime] ?? { account: "", quotaResetTime: true };
  }

  // 枠の行の upsert。鍵は基盤・account・window（別の window の行は上書きしない）。
  seen(runtime: RuntimeId, ev: QuotaEvent): void {
    if (!STATUSES.includes(ev.status)) return;   // 台帳の CHECK に無い状態は書かない（塞がりの判定は rejected だけを見る）
    const { account } = this.#rt(runtime);
    const window = ev.window ?? "";
    const resetsAt = typeof ev.resetsAt === "number" && Number.isFinite(ev.resetsAt) ? ev.resetsAt : null;
    this.#ctx.db.prepare(
      `INSERT INTO quotas (server_id, runtime, account, window, status, resets_at, seen_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (server_id, runtime, account, window) DO UPDATE SET status = excluded.status, resets_at = excluded.resets_at, seen_at = excluded.seen_at, raw = excluded.raw`,
    ).run(this.#ctx.serverId, runtime, account, window, ev.status, resetsAt, this.#ctx.clock.now(), JSON.stringify(ev.raw ?? null));
    this.#ctx.emit({ type: "quota", runtime, account, window });
  }

  // どれかの窓が rejected で、まだ解けていなければ、その中の最も遅い時刻。過ぎた時刻は返さない（順番待ちが回り続けるため）。
  blockedUntil(runtime: RuntimeId): number | null {
    const { account } = this.#rt(runtime);
    const row = this.#ctx.db.prepare(
      `SELECT MAX(resets_at) AS at FROM quotas
       WHERE server_id = ? AND runtime = ? AND account = ? AND status = 'rejected' AND resets_at IS NOT NULL AND resets_at > ?`,
    ).get(this.#ctx.serverId, runtime, account, this.#ctx.clock.now()) as { at: number | null };
    return row.at ?? null;
  }

  // 上限で止まったターンを待たせるなら、やり直す時刻。合わなければ "fail"（core が failed にし、あなたの番に出す）。
  onQuotaError(turn: { id: string; attempt: number }, runtime: RuntimeId, resetsAt: number | null): { retryDueAt: number } | "fail" {
    const now = this.#ctx.clock.now();
    const at = this.#resetAt(runtime, resetsAt, now);
    if (at === null) return "fail";
    if (at < now - RECENT_MS || at > now + HORIZON_MS) return "fail";
    if (turn.attempt >= MAX_ATTEMPT) return "fail";
    return { retryDueAt: Math.max(at + SLACK_MS, now + MIN_WAIT_MS) };
  }

  // 解ける時刻: Event の値 → 直近 10 分に見た rejected の行の最も遅い値 → 時刻を出さない基盤だけ既定の待ち。
  #resetAt(runtime: RuntimeId, resetsAt: number | null, now: number): number | null {
    if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) return resetsAt;
    const rt = this.#rt(runtime);
    const row = this.#ctx.db.prepare(
      `SELECT MAX(resets_at) AS at FROM quotas
       WHERE server_id = ? AND runtime = ? AND account = ? AND status = 'rejected' AND resets_at IS NOT NULL AND seen_at >= ?`,
    ).get(this.#ctx.serverId, runtime, rt.account, now - RECENT_MS) as { at: number | null };
    if (row.at !== null) return row.at;
    return rt.quotaResetTime ? null : now + DEFAULT_WAIT_MS;
  }
}
