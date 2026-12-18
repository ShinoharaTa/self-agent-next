// ターンの状態の書き手（docs/design/m1-core.md §2）。turns.status と sessions.status を書くのは、この applyTurn だけ。
// 移りは「元の状態が表のどれか」を条件にした 1 文の UPDATE で書く。変わった行が 0 なら負け（止めると終わりの競合など）で、何もしない。
import type { Gate } from "../ports.ts";
import { newId } from "../lib/id.ts";
import { createNotice } from "./notices.ts";
import { appendLine, getTurn, lastTurn, type Ctx, type SessionStatus, type TurnStatus } from "./store.ts";

// 移り先 → 移ってよい元（§2 の表）。queued は新しいターンを作る時だけ。
const FROM: Record<Exclude<TurnStatus, "queued">, TurnStatus[]> = {
  running: ["queued", "waiting_approval"],
  waiting_approval: ["running"],
  done: ["running", "waiting_approval"],
  quota_wait: ["running", "waiting_approval"],
  failed: ["running", "waiting_approval", "queued"],   // queued は順番待ちから始められなかった物（queue.ts）
  interrupted: ["running", "waiting_approval"],
  stopped: ["queued", "running", "waiting_approval", "quota_wait"],
  retried: ["quota_wait"],
};

// ターンが終わる移り（turn.ended を出し、pending の承認を取り消す）
const ENDS: TurnStatus[] = ["done", "failed", "stopped", "interrupted", "quota_wait", "retried"];
// あなたの番に出す終わり（dedupe_key は turn:<id>:<種類>）
const NOTICE: Partial<Record<TurnStatus, "done" | "failed" | "interrupted">> = { done: "done", failed: "failed", interrupted: "interrupted" };

// sessions.status は最後のターンの写し
const SESSION_OF: Record<TurnStatus, SessionStatus> = {
  queued: "queued", running: "running", waiting_approval: "waiting_approval", quota_wait: "quota_wait",
  failed: "failed", interrupted: "interrupted", done: "idle", stopped: "idle", retried: "idle",
};

export type NewTurn = {
  id?: string; sessionId: string; origin: "owner" | "retry"; via: string; prompt: string;
  retryOf?: string | null; attempt?: number;
};
type TurnSet = {
  owner_boot?: string; unit?: string; error_kind?: string; error_raw?: string; usage?: string; digest?: string; retry_due_at?: number | null;
};
export type TurnChange =
  | { to: "queued"; turn: NewTurn }   // （無し）→ queued。発言の行（user）も足す
  | { to: Exclude<TurnStatus, "queued">; turnId: string; set?: TurnSet; line?: string; notice?: string };   // line = system の行、notice = 知らせの本文

// 移せたら true（queued は作ったターンの id を返す）。負けたら false で、何も書かない。
// Gate.endTurn は同じトランザクションの中で呼ぶ（§2「ターンが終わる時の決まり」）。
export function applyTurn(ctx: Ctx, gate: Pick<Gate, "endTurn">, change: TurnChange): string | false {
  return ctx.tx(() => {
    const now = ctx.clock.now();
    let turnId: string;
    let sessionId: string;
    if (change.to === "queued") {
      const t = change.turn;
      turnId = t.id ?? newId("t", now);
      sessionId = t.sessionId;
      ctx.db.prepare(
        "INSERT INTO turns (id, session_id, status, origin, via, prompt, retry_of, attempt, created_at) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)",
      ).run(turnId, sessionId, t.origin, t.via, t.prompt, t.retryOf ?? null, t.attempt ?? 0, now);
      appendLine(ctx, sessionId, turnId, "user", { text: t.prompt });
    } else {
      turnId = change.turnId;
      const from = FROM[change.to];
      const set = Object.entries(change.set ?? {});
      const cols = set.map(([k]) => `${k} = ?`);
      if (change.to === "running") cols.push("started_at = COALESCE(started_at, ?)");
      else if (ENDS.includes(change.to)) cols.push("ended_at = COALESCE(ended_at, ?)");
      const sql = `UPDATE turns SET status = ?${cols.map((c) => ", " + c).join("")} WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`;
      const args = [change.to, ...set.map(([, v]) => v ?? null), ...(change.to === "waiting_approval" ? [] : [now]), turnId, ...from];
      if (ctx.db.prepare(sql).run(...args).changes === 0) return false;
      sessionId = getTurn(ctx.db, turnId)!.session_id;
      if (ENDS.includes(change.to)) gate.endTurn(turnId);
      if (change.line) appendLine(ctx, sessionId, turnId, "system", { text: change.line });
      const kind = NOTICE[change.to];
      if (kind) createNotice(ctx, { kind, sessionId, turnId, dedupeKey: `turn:${turnId}:${kind}`, body: change.notice ?? kind });
    }
    const last = lastTurn(ctx.db, sessionId)!;
    ctx.db.prepare("UPDATE sessions SET status = ?, status_at = ? WHERE id = ?").run(SESSION_OF[last.status], now, sessionId);
    if (change.to !== "queued" && ENDS.includes(change.to)) ctx.emit({ type: "turn.ended", turnId, sessionId, status: change.to });
    ctx.emit({ type: "session", sessionId });
    return turnId;
  });
}
