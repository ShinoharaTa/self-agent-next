// Runtime と Event の型（docs/design/m1-core.md §3.1）。型だけで、実行時の文を持たない。

export type RuntimeId = "claude" | "codex" | "agy" | "fake";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type ErrorKind = "quota" | "auth" | "stopped" | "crashed" | "runtime" | "unknown";   // 対応は §3.3
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; modelCalls: number; durationMs: number };
export type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };
export type McpDegraded = "too-big" | "not-json" | "not-file" | "unreadable" | "bad-name" | "bad-shape" | "too-many";   // 前の 4 つは読めずに MCP 無し、後の 3 つは一部を落とした
export type Probe = { signedIn: boolean; expiresAt: number | null };
export type TurnSpec = {
  turnId: string; sessionId: string; cwd: string; model: string | null; effort: Effort | null;
  conversationId: string | null;   // 在れば再開
  prompt: string;                  // 頭の 1 行（§3.3）を付け終えた文
  env: Record<string, string>;     // Server が足す印（SAN_TURN）
  unit: string;                    // 入れ物の名前（§8）
  judge: (tool: string, input: Record<string, unknown>) => "ask" | "pass";  // san の判定。ask の物は、基盤の側の設定で通る物でも必ず permission_request にする（§5.5 の 8）
};
export type Event =
  | { type: "started"; conversationId: string }
  | { type: "text"; text: string }                                         // 返事の文（メッセージ単位。M1 は 1 字ずつは流さない）
  | { type: "tool"; callId: string; name: string; summary: string; ok: boolean }   // 道具が終わった時に 1 回
  | { type: "permission_request"; requestId: string; tool: string; input: Record<string, unknown>; title?: string }
  | { type: "question"; requestId: string; questions: Question[] }
  | { type: "quota"; status: "allowed" | "warning" | "rejected"; window: string; resetsAt: number | null; raw: unknown }  // resetsAt は ms。window が無い基盤は ""
  | { type: "notice"; kind: "mcp_degraded"; reason: McpDegraded; count: number }   // MCP の設定を読めずに MCP 無しで起こした（count は 0）・一部を渡さなかった（count は数）。始めの前に出る。名前・値は載せない（#50）
  | { type: "result"; conversationId: string; usage: Usage }
  | { type: "error"; kind: ErrorKind; message: string; resetsAt?: number | null; raw: unknown };   // resetsAt は kind=quota のとき（ms）
export type Answer = { requestId: string } & ({ behavior: "allow"; answers?: Record<string, string> } | { behavior: "deny"; message: string });  // answers は question のとき（問いの文 → 答え）
export interface Runtime {
  readonly id: RuntimeId;
  readonly caps: { perCallApproval: boolean; quotaResetTime: boolean };   // 基盤の差。札に 1 行で出す。Codex の exec・agy は false で、permission_request を出さず resetsAt は null
  probe(): Promise<Probe>;                                                 // モデルを呼ばない
  fingerprint(spec: { model: string | null; effort: Effort | null }): string;  // G3。固定の追記 + 道具の定義の版 + モデル + effort の SHA-256
  run(spec: TurnSpec): AsyncIterable<Event>;                               // 1 ターン。最後は result か error のどちらか 1 つ
  answer(turnId: string, answer: Answer): void;
  cancel(turnId: string): Promise<void>;                                   // 入れ物ごと止める。止まった後に解決する
}
