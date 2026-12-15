// キャッシュの確かめ（G3、A20 と san cache-check の元）。ターンを始める時に sessions.prompt_hash に記録した指紋と、
// 今の版の基盤が出す指紋を比べ、変わるセッションを数える。記録の無い（まだ走っていない）セッションと、基盤の無いセッションは数えない。
import type { Effort, Runtime } from "../runtime/types.ts";
import type { Ctx } from "./store.ts";

export type CacheCheck = { total: number; changed: number; sessions: { id: string; title: string }[] };

export function cacheCheck(ctx: Ctx, runtimes: Runtime[]): CacheCheck {
  const byId = new Map(runtimes.map((r) => [r.id as string, r]));
  const rows = ctx.db.prepare(
    "SELECT id, title, runtime, model, effort, prompt_hash FROM sessions WHERE server_id = ? AND prompt_hash IS NOT NULL ORDER BY created_at, rowid",
  ).all(ctx.serverId) as { id: string; title: string; runtime: string; model: string | null; effort: string | null; prompt_hash: string }[];
  let total = 0;
  const changed: { id: string; title: string }[] = [];
  for (const s of rows) {
    const rt = byId.get(s.runtime);
    if (!rt) continue;
    total++;
    if (rt.fingerprint({ model: s.model, effort: s.effort as Effort | null }) !== s.prompt_hash) changed.push({ id: s.id, title: s.title });
  }
  return { total, changed: changed.length, sessions: changed };
}
