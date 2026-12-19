// Runtime と Event の型（docs/design/m1-core.md §3.1）。型だけで、実行時の文を持たない。

export type RuntimeId = "claude" | "codex" | "agy" | "fake";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type ErrorKind = "quota" | "auth" | "stopped" | "crashed" | "runtime" | "unknown";   // 対応は §3.3
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; modelCalls: number; durationMs: number };
export type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };
export type McpDegraded = "too-big" | "not-json" | "not-file" | "unreadable" | "bad-name" | "bad-shape" | "too-many";   // 前の 4 つは読めずに MCP 無し、後の 3 つは一部を落とした
// soft_deny が在った（flag 層で既定を残した）・shell 以外の permissions.allow が在った（分類器を飛ばしうる）・additionalDirectories が在った・プロジェクト側の autoMode.environment が在った
export type AutoSettings = "auto-soft-deny" | "permissions-allow" | "additional-directories" | "auto-environment";
export type Probe = { signedIn: boolean; expiresAt: number | null };
export type TurnSpec = {
  turnId: string; sessionId: string; cwd: string; model: string | null; effort: Effort | null;
  conversationId: string | null;   // 在れば再開
  prompt: string;                  // 頭の 1 行（§3.3）を付け終えた文
  env: Record<string, string>;     // Server が足す印（SAN_TURN）
  unit: string;                    // 入れ物の名前（§8）
  judge: (tool: string, input: Record<string, unknown>) => "ask" | "pass";  // san の判定。ask の物は、基盤の側の設定で通る物でも必ず permission_request にする（§5.5 の 8）
  card?: (tool: string, input: Record<string, unknown>) => boolean;          // カードに残す 5 種（危険の印・self・remote_destroy・secret・guard）に当たるか。オートモードで使う（discord.md §3.2）。無ければ judge の ask をカードにする
};
// オートモードで canUseTool に来た物の理由（discord.md §3.5）。reasonType は基盤の decisionReasonType（hook・classifier など。無ければ ""）。
// unchecked は分類器が見ていない（autoModeUnchecked）。在る permission_request は、san の判定が通すでも必ずカードにする
export type AutoAsk = { reasonType: string; reason: string; unchecked: boolean };
// ターンを止めた訳（オートモード。discord.md §3.5）: 起きたモード・途中のモードが auto でない ／「断り続けた」カードの上限 ／ カードの全部の上限
export type AutoStop = "not_auto" | "card_limit" | "card_total";
export type Event =
  | { type: "started"; conversationId: string }
  | { type: "text"; text: string }                                         // 返事の文（メッセージ単位。M1 は 1 字ずつは流さない）
  | { type: "tool"; callId: string; name: string; summary: string; ok: boolean }   // 道具が終わった時に 1 回
  | { type: "permission_request"; requestId: string; tool: string; input: Record<string, unknown>; title?: string; auto?: AutoAsk }
  | { type: "auto_denied"; callId: string; tool: string; summary: string; reasonType: string; reason: string }   // 分類器などが人を通さずに断った（オートモード。discord.md §3.1）
  | { type: "question"; requestId: string; questions: Question[] }
  | { type: "quota"; status: "allowed" | "warning" | "rejected"; window: string; resetsAt: number | null; raw: unknown }  // resetsAt は ms。window が無い基盤は ""
  | { type: "notice"; kind: "mcp_degraded"; reason: McpDegraded; count: number }   // MCP の設定を読めずに MCP 無しで起こした（count は 0）・一部を渡さなかった（count は数）。始めの前に出る。名前・値は載せない（#50）
  | { type: "notice"; kind: "auto_settings"; reason: AutoSettings; count: number; tools: string[]; other: number }   // オートモードの層の知らせ（#85）: 数と道具の名前（other は名前の形に合わない規則の数）。始めの前に出る。規則の文・パス・値は載せない
  | { type: "result"; conversationId: string; usage: Usage }
  | { type: "error"; kind: ErrorKind; message: string; resetsAt?: number | null; raw: unknown; cause?: AutoStop };   // resetsAt は kind=quota のとき（ms）。cause はオートモードで止めた訳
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
