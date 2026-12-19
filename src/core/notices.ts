// あなたの番の行（docs/design/m1-core.md §1 notices）。handled_at IS NULL の行が「あなたの番」。
// dedupe_key の UNIQUE で、同じ出来事で 2 度作らない（T2）。承認・質問の行は Gate（#20）がここを呼んで作る・片付ける。
import { newId } from "../lib/id.ts";
import { CoreError, type Ctx } from "./store.ts";

export type NoticeKind = "approval" | "question" | "failed" | "interrupted" | "done" | "signin_expiry" | "pin" | "hand";   // pin は D8（005-pin）・hand は右腕の上限の知らせ（D9b。006-reports）
export type NoticeRow = {
  id: string; server_id: string; kind: NoticeKind; session_id: string | null; turn_id: string | null; approval_id: string | null;
  dedupe_key: string; body: string; due_at: number | null; created_at: number; handled_at: number | null; sent_at: number | null; send_error: string | null;
};

export type NewNotice = {
  kind: NoticeKind; dedupeKey: string; body: string;
  sessionId?: string | null; turnId?: string | null; approvalId?: string | null; dueAt?: number | null;
};

// 作った id を返す。同じ dedupe_key が既に在れば作らずに null。
export function createNotice(ctx: Ctx, n: NewNotice): string | null {
  const now = ctx.clock.now();
  const id = newId("n", now);
  const r = ctx.db.prepare(
    `INSERT INTO notices (id, server_id, kind, session_id, turn_id, approval_id, dedupe_key, body, due_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dedupe_key) DO NOTHING`,
  ).run(id, ctx.serverId, n.kind, n.sessionId ?? null, n.turnId ?? null, n.approvalId ?? null, n.dedupeKey, n.body, n.dueAt ?? null, now);
  if (r.changes === 0) return null;
  ctx.emit({ type: "notice.created", noticeId: id });
  return id;
}

function handle(ctx: Ctx, where: string, args: (string | number)[]): number {
  const rows = ctx.db.prepare(`UPDATE notices SET handled_at = ? WHERE handled_at IS NULL AND ${where} RETURNING id`)
    .all(ctx.clock.now(), ...args) as { id: string }[];
  for (const r of rows) ctx.emit({ type: "notice.handled", noticeId: r.id });
  return rows.length;
}

// 次の発言・［続ける］を送った時に、そのセッションの done・failed・interrupted を片付ける。
export function handleTurnNotices(ctx: Ctx, sessionId: string): number {
  return handle(ctx, "session_id = ? AND kind IN ('done', 'failed', 'interrupted')", [sessionId]);
}

// 承認・質問が allowed / denied / cancelled になった時に片付ける（Gate が呼ぶ）。
export function handleApprovalNotice(ctx: Ctx, approvalId: string): number {
  return handle(ctx, "approval_id = ?", [approvalId]);
}

// ［片付ける］（A5）。無い → 404。pending の承認の行 → 409。
export function ackNotice(ctx: Ctx, id: string): void {
  ctx.tx(() => {
    const row = ctx.db.prepare(
      "SELECT n.id, a.status AS approval_status FROM notices n LEFT JOIN approvals a ON a.id = n.approval_id WHERE n.id = ? AND n.server_id = ?",
    ).get(id, ctx.serverId) as { id: string; approval_status: string | null } | undefined;
    if (!row) throw new CoreError(404, "not_found", "知らせが無い");
    if (row.approval_status === "pending") throw new CoreError(409, "approval_pending", "承認が決まっていない");
    handle(ctx, "id = ?", [id]);
  });
}

// そのセッションの未処理の知らせ（承認の行は状態つき）。
export function openNotices(ctx: Ctx, sessionId: string): (NoticeRow & { approval_status: string | null })[] {
  return ctx.db.prepare(
    `SELECT n.*, a.status AS approval_status FROM notices n LEFT JOIN approvals a ON a.id = n.approval_id
     WHERE n.session_id = ? AND n.handled_at IS NULL ORDER BY n.created_at, n.rowid`,
  ).all(sessionId) as (NoticeRow & { approval_status: string | null })[];
}
