// 起動時の片付け（docs/design/m1-core.md §2 → interrupted、S6）。
// 持ち主の起動（owner_boot）が今の起動と違う running / waiting_approval のターンを interrupted に倒し、
// 自分の接頭辞の scope を全部止める。自動では続けない。queued と quota_wait は残す（順番待ちと quota/retry が拾う）。
// 右腕の札（D2b）は生きている物を全部失効させる（再起動をまたいで使わせない）。
import type { Gate, Scopes } from "../ports.ts";
import { endAllGrants } from "./grants.ts";
import { applyTurn } from "./state.ts";
import type { Ctx } from "./store.ts";

export const INTERRUPTED_TEXT = "Server の再起動で中断しました";

export function unitPrefix(serverId: string): string {
  return `san-${serverId}-`;
}

// 倒したターンの id を返す。
export async function recover(ctx: Ctx, gate: Pick<Gate, "endTurn">, scopes: Scopes, bootId: string): Promise<string[]> {
  const orphans = ctx.db.prepare(
    `SELECT t.id FROM turns t JOIN sessions s ON s.id = t.session_id
     WHERE s.server_id = ? AND t.status IN ('running', 'waiting_approval') AND (t.owner_boot IS NULL OR t.owner_boot <> ?)
     ORDER BY t.created_at, t.rowid`,
  ).all(ctx.serverId, bootId) as { id: string }[];
  endAllGrants(ctx);
  const out: string[] = [];
  for (const { id } of orphans) {
    if (applyTurn(ctx, gate, { to: "interrupted", turnId: id, line: INTERRUPTED_TEXT, notice: INTERRUPTED_TEXT })) out.push(id);
  }
  for (const unit of await scopes.list(unitPrefix(ctx.serverId))) await scopes.stop(unit);
  return out;
}
