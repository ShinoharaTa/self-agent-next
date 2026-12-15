// 順番待ち（docs/design/m1-core.md §2 queued → running）。同じプロジェクト（= 同じ cwd）で動くのは同時に 1 つ。
// 古い順に、プロジェクトが空いていて、基盤の枠が塞がっていない物を始める。塞がっていれば解ける時刻に回し直す。
import type { QuotaPolicy } from "../ports.ts";
import type { RuntimeId } from "../runtime/types.ts";
import type { Ctx, TurnRow } from "./store.ts";

export type QueueHooks = {
  start: (turn: TurnRow, runtime: string) => boolean;   // queued → running に移せたら true
  busy: () => Iterable<string>;                         // 台帳では終わっていても、まだ scope を止め終えていないプロジェクト
  fail: (turn: TurnRow, e: unknown) => void;             // start が投げた（そのターンを failed に）
};

export class Queue {
  readonly #ctx: Ctx;
  readonly #quota: QuotaPolicy;
  readonly #hooks: QueueHooks;
  #timer: { at: number; cancel: () => void } | null = null;
  #pumping = false;
  #again = false;
  #closed = false;

  constructor(ctx: Ctx, quota: QuotaPolicy, hooks: QueueHooks) {
    this.#ctx = ctx;
    this.#quota = quota;
    this.#hooks = hooks;
  }

  // ターンの終わり・起動時・発言・やり直し・塞がりの解ける時刻に呼ぶ。
  pump(): void {
    if (this.#closed) return;
    if (this.#pumping) {
      this.#again = true;
      return;
    }
    this.#pumping = true;
    try {
      do {
        this.#again = false;
        this.#once();
      } while (this.#again && !this.#closed);
    } finally {
      this.#pumping = false;
    }
  }

  close(): void {
    this.#closed = true;
    this.#timer?.cancel();
    this.#timer = null;
  }

  #once(): void {
    const { db, serverId } = this.#ctx;
    const queued = db.prepare(
      `SELECT t.*, s.project_id AS project_id, s.runtime AS runtime FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE t.status = 'queued' AND s.server_id = ? ORDER BY t.created_at, t.rowid`,
    ).all(serverId) as (TurnRow & { project_id: string; runtime: string })[];
    const busy = new Set((db.prepare(
      `SELECT DISTINCT s.project_id AS project_id FROM turns t JOIN sessions s ON s.id = t.session_id
       WHERE t.status IN ('running', 'waiting_approval') AND s.server_id = ?`,
    ).all(serverId) as { project_id: string }[]).map((r) => r.project_id));
    for (const p of this.#hooks.busy()) busy.add(p);
    let wake: number | null = null;
    for (const t of queued) {
      if (busy.has(t.project_id)) continue;
      const until = this.#quota.blockedUntil(t.runtime as RuntimeId);
      if (until !== null) {
        wake = wake === null ? until : Math.min(wake, until);
        continue;
      }
      try {
        if (this.#hooks.start(t, t.runtime)) busy.add(t.project_id);
      } catch (e) {
        try {
          this.#hooks.fail(t, e);   // 1 件が投げても、ほかの順番待ちは回す
        } catch {
          // 失敗にも書けなければ queued のまま残す（次の pump で再び試す）
        }
      }
    }
    this.#arm(wake);
  }

  // 塞がりの解ける時刻に回し直す（一番早い物 1 つ）。
  #arm(at: number | null): void {
    if (this.#timer && this.#timer.at === at) return;
    this.#timer?.cancel();
    this.#timer = null;
    if (at === null) return;
    const cancel = this.#ctx.clock.setTimeout(() => {
      this.#timer = null;
      this.pump();
    }, Math.max(0, at - this.#ctx.clock.now()));
    this.#timer = { at, cancel };
  }
}
