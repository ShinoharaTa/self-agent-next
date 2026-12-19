// issue をまたぐ口（docs/design/m1-core.md §3.2）。型だけで、実行時の文を持たない。#18 以降はこの型にだけ依る。
import type { Answer, AutoAsk, Event, McpDegraded, RuntimeId } from "./runtime/types.ts";

export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): () => void }   // 戻り値は取り消し。本物は lib/clock.ts（#17）
export interface Scopes {                       // 実装は os/scope.ts（#18）。core（#19）は引数で受け、テストでは偽を渡す
  list(prefix: string): Promise<string[]>;      // その接頭辞で生きている unit の名前
  stop(unit: string): Promise<void>;            // 無ければ何もしない
}
export type Policy = { edit_in_cwd?: boolean; bash_allow?: string[]; tools_allow?: string[] };
export type Ask = { turnId: string; sessionId: string; cwd: string; policy: Policy; requestId: string; kind: "permission" | "question"; tool: string; input: Record<string, unknown>; title?: string; auto?: AutoAsk };   // auto が在れば判定が通すでも行を作る（discord.md §3.5）
export interface Gate {                         // 実装は approvals/gate.ts（#20）。core のテストでは「全部 deny」の偽
  judge(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): "ask" | "pass";   // §5.1 の判定（ask と同じ）。core が TurnSpec.judge に束ねて渡す（§5.5 の 8）
  card?(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): boolean;   // カードに残す 5 種に当たるか（discord.md §3.2）。core が TurnSpec.card に束ねる
  ask(req: Ask): { pending: boolean; answer: Promise<Answer> };                  // pending=false は行を作らずに通した。answer は必ず 1 回だけ解決する
  endTurn(turnId: string): void;                                                 // 残った pending を cancelled にし、answer を deny で解決する
}
export interface QuotaPolicy {                  // 実装は quota/*（#21）。core のテストでは「見ない・塞がない・常に fail」の偽
  seen(runtime: RuntimeId, ev: Extract<Event, { type: "quota" }>): void;         // 枠の行の upsert
  blockedUntil(runtime: RuntimeId): number | null;                               // 塞がっていれば解ける時刻（ms）
  onQuotaError(turn: { id: string; attempt: number }, runtime: RuntimeId, resetsAt: number | null): { retryDueAt: number } | "fail";
}
export interface TurnControl {                  // 実装は core/sessions.ts（#19）。#21 が呼ぶ。ターンを作る・状態を書くのは core の側
  retry(turnId: string): void;                  // quota_wait → retried と、新しいターン（queued）
  stop(turnId: string, via: string): void;      // ［やり直さない］
  pump(): void;                                 // 順番待ちを回す
}
export type BusEvent =                          // プロセス内の出来事。SSE（#23）と知らせ（#22）の元。中身は id だけで、受けた側が台帳から読む
  | { type: "line"; seq: number; sessionId: string }
  | { type: "session"; sessionId: string }                                      // 状態が変わった
  | { type: "turn.ended"; turnId: string; sessionId: string; status: string }   // done・failed・stopped・interrupted・quota_wait・retried
  | { type: "approval"; approvalId: string }                                    // 出来た・決まった
  | { type: "notice.created"; noticeId: string } | { type: "notice.handled"; noticeId: string }
  | { type: "quota"; runtime: RuntimeId; account: string; window: string }
  | { type: "mcp_degraded"; reason: McpDegraded; sessionId: string; turnId: string };   // MCP 無し・一部を落として起こした。同じ理由で起動中に 1 回だけ。後の段（Discord）で知らせに繋ぐ（#50）。今は聞き手が無い
export interface Bus { emit(e: BusEvent): void; on(fn: (e: BusEvent) => void): () => void }   // 実装は core/bus.ts（#19）
