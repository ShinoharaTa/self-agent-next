// 右腕の回数の上限（docs/design/discord.md §2 の「回数の上限」・§6 の 3。D9b）。右腕の unit のメモリでなく Server の台帳（hand_uses）で数えるので、
// 右腕の上げ直しで戻らない。超えたら 403 hand_limit（理由）と、上限の知らせ（notices の kind 'hand'）を窓の長さに 1 回（#右腕 と san inbox に出る）。
// - new: via=hand の起こす（A10）は 1 日 HAND_NEW_PER_DAY 件（設計 §2）
// - send: via=hand の送る・続ける（A13・A15）は 1 時間 HAND_SEND_PER_HOUR 回（設計に数が無いので D9a の 1 時間 20 ターンと同じ桁）
// - event: 出来事起点のターン（報告を右腕に配る数）は 1 時間 HAND_EVENT_PER_HOUR 回（設計 §2「右腕が自分から動くのは 1 時間に 12 回まで」）
import { audit, type Actor } from "./audit.ts";
import { createNotice } from "./notices.ts";
import { CoreError, type Ctx } from "./store.ts";

export const HAND_NEW_PER_DAY = 20;
export const HAND_SEND_PER_HOUR = 20;
export const HAND_EVENT_PER_HOUR = 12;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export type HandUse = "new" | "send" | "event";

export const HAND_LIMITS: Record<HandUse, { max: number; windowMs: number; text: string }> = {
  new: { max: HAND_NEW_PER_DAY, windowMs: DAY_MS, text: `右腕が起こすセッションが 1 日 ${HAND_NEW_PER_DAY} 件の上限に当たった。続きは CLI か、時間を置いてから` },
  send: { max: HAND_SEND_PER_HOUR, windowMs: HOUR_MS, text: `右腕の送りが 1 時間 ${HAND_SEND_PER_HOUR} 回の上限に当たった。続きは CLI か、時間を置いてから` },
  event: { max: HAND_EVENT_PER_HOUR, windowMs: HOUR_MS, text: `右腕への報告が 1 時間 ${HAND_EVENT_PER_HOUR} 回の上限に当たった。この後の報告は右腕に渡さない（進み具合とカードはこのまま出る）` },
};

// 窓（直近の windowMs）の中の数
export function handUsed(ctx: Ctx, kind: HandUse): number {
  const since = ctx.clock.now() - HAND_LIMITS[kind].windowMs;
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM hand_uses WHERE server_id = ? AND kind = ? AND at > ?").get(ctx.serverId, kind, since) as { n: number }).n;
}

export function handRoom(ctx: Ctx, kind: HandUse): boolean {
  return handUsed(ctx, kind) < HAND_LIMITS[kind].max;
}

// 1 回数える（受かった後に）。窓より古い行は消す（溜めない）
export function handUse(ctx: Ctx, kind: HandUse): void {
  const now = ctx.clock.now();
  ctx.tx(() => {
    ctx.db.prepare("DELETE FROM hand_uses WHERE server_id = ? AND at <= ?").run(ctx.serverId, now - DAY_MS);
    ctx.db.prepare("INSERT INTO hand_uses (server_id, kind, at) VALUES (?, ?, ?)").run(ctx.serverId, kind, now);
  });
}

// 上限に当たった知らせ。直近の窓（windowMs）の中に同じ種類の知らせが在れば出さない（= 窓の長さに 1 回）。audit には毎回残す
export function handLimitHit(ctx: Ctx, kind: HandUse, actor: Actor): void {
  const l = HAND_LIMITS[kind];
  const now = ctx.clock.now();
  ctx.tx(() => {
    audit(ctx, actor, "hand.limit", `hand:${kind}`, { max: l.max, window_ms: l.windowMs });
    const recent = ctx.db.prepare("SELECT 1 FROM notices WHERE server_id = ? AND kind = 'hand' AND dedupe_key LIKE ? AND created_at > ? LIMIT 1")
      .get(ctx.serverId, `hand:${kind}:%`, now - l.windowMs);
    if (!recent) createNotice(ctx, { kind: "hand", dedupeKey: `hand:${kind}:${now}`, body: l.text });
  });
}

// via=hand の起こす・送るの前に。上限なら知らせて 403
export function checkHandLimit(ctx: Ctx, kind: "new" | "send", actor: Actor): void {
  if (handRoom(ctx, kind)) return;
  handLimitHit(ctx, kind, actor);
  throw new CoreError(403, "hand_limit", HAND_LIMITS[kind].text);
}
