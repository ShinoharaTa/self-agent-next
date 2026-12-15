// 監査の記録（docs/design/m1-core.md §1 audit）。追記だけ。detail に発言の本文・秘密を入れない。
import type { Ctx } from "./store.ts";

export type Actor = { via: string; deviceId?: string | null };   // via: 'web'|'cli'|'timer'|'system'

export function audit(ctx: Ctx, actor: Actor, action: string, target: string, detail: Record<string, unknown> = {}): void {
  ctx.db.prepare("INSERT INTO audit (server_id, at, via, device_id, action, target, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(ctx.serverId, ctx.clock.now(), actor.via, actor.deviceId ?? null, action, target, JSON.stringify(detail));
}
