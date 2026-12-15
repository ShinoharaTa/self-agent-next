// 自動のやり直し（docs/design/m1-core.md §6）。利用枠待ちのターンを、予約の時刻（turns.retry_due_at）が来たら古い順に 1 件ずつ放つ。
// 前のやり直しのターンが終わってから 10 分は次を放たない。ターンを作る・状態を書くのは core（TurnControl.retry）で、ここは「いつ・どれを」だけ。
// 予約は台帳に在るので、起動のたびに start() で読み直す。
import type { Ctx } from "../core/store.ts";
import type { Bus, TurnControl } from "../ports.ts";

export const RETRY_GAP_MS = 10 * 60_000;   // 前のやり直しのターンの終わりから、次を放つまでの間

type Due = { id: string; retry_due_at: number };

export class Retrier {
  readonly #ctx: Ctx;
  readonly #control: Pick<TurnControl, "retry">;
  readonly #bus: Pick<Bus, "on">;
  #off: (() => void) | null = null;
  #timer: { at: number; cancel: () => void } | null = null;
  #holdUntil = 0;   // retry が投げた・効かなかったときは、間を空けて試し直す（0ms で回り続けない）
  #closed = false;

  constructor(ctx: Ctx, control: Pick<TurnControl, "retry">, bus: Pick<Bus, "on">) {
    this.#ctx = ctx;
    this.#control = control;
    this.#bus = bus;
  }

  // 起動時（core の start の後）。ターンの終わりを聞き、台帳の予約から次の時刻を決める。
  start(): void {
    if (this.#closed || this.#off) return;
    this.#off = this.#bus.on((e) => {
      if (e.type === "turn.ended") this.#arm();   // 聞き手の中では台帳に書かない（時刻を決め直すだけ）
    });
    this.#arm();
  }

  close(): void {
    this.#closed = true;
    this.#off?.();
    this.#off = null;
    this.#timer?.cancel();
    this.#timer = null;
  }

  // 次に放てる時刻。放つ物が無い・やり直しのターンが生きている間は null（終わりを turn.ended で聞く）。
  next(): number | null {
    const { db, serverId } = this.#ctx;
    const live = db.prepare(
      `SELECT 1 FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE s.server_id = ? AND t.origin = 'retry' AND t.status IN ('queued', 'running', 'waiting_approval') LIMIT 1`,
    ).get(serverId);
    if (live) return null;
    const due = db.prepare(
      `SELECT MIN(t.retry_due_at) AS at FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE s.server_id = ? AND t.status = 'quota_wait' AND t.retry_due_at IS NOT NULL`,
    ).get(serverId) as { at: number | null };
    if (due.at === null) return null;
    const last = db.prepare(
      `SELECT MAX(t.ended_at) AS at FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE s.server_id = ? AND t.origin = 'retry' AND t.ended_at IS NOT NULL`,
    ).get(serverId) as { at: number | null };
    return Math.max(due.at, last.at === null ? 0 : last.at + RETRY_GAP_MS, this.#holdUntil);
  }

  #arm(): void {
    if (this.#closed) return;
    const at = this.next();
    if (this.#timer && this.#timer.at === at) return;
    this.#timer?.cancel();
    this.#timer = null;
    if (at === null) return;
    const cancel = this.#ctx.clock.setTimeout(() => {
      this.#timer = null;
      this.#fire();
    }, Math.max(0, at - this.#ctx.clock.now()));
    this.#timer = { at, cancel };
  }

  // 予約の時刻が来た物のうち、一番古いターン（created_at）を 1 件だけ放つ。
  #fire(): void {
    if (this.#closed) return;
    const now = this.#ctx.clock.now();
    const at = this.next();
    if (at !== null && at <= now) {
      const turn = this.#ctx.db.prepare(
        `SELECT t.id, t.retry_due_at FROM turns t JOIN sessions s ON s.id = t.session_id
         WHERE s.server_id = ? AND t.status = 'quota_wait' AND t.retry_due_at IS NOT NULL AND t.retry_due_at <= ?
         ORDER BY t.created_at, t.rowid LIMIT 1`,
      ).get(this.#ctx.serverId, now) as Due | undefined;
      if (turn) {
        try {
          this.#control.retry(turn.id);
        } catch (e) {
          console.error(`quota: やり直しを放てない: ${e instanceof Error ? e.message : String(e)}`);
        }
        const still = this.#ctx.db.prepare("SELECT 1 FROM turns WHERE id = ? AND status = 'quota_wait'").get(turn.id);
        if (still) this.#holdUntil = now + RETRY_GAP_MS;
      }
    }
    this.#arm();
  }
}
