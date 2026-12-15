// 基盤の子の環境（docs/design/m1-core.md §8 の「子の環境（R4）」）。
// API キーなどが在るとサブスクより優先されて従量課金に落ちるので、名前で落とし、Server の印（SAN_TURN）を足す。
// ANTHROPIC_ には BASE_URL・AUTH_TOKEN・API_KEY・CUSTOM_HEADERS・MODEL 系の上書きが、CLAUDE_CODE_ には USE_BEDROCK・USE_VERTEX・OAUTH_TOKEN が入る。

const DROP_PREFIX = ["ANTHROPIC_", "CLAUDE_CODE_", "CODEX_", "OPENAI_"];
const DROP_NAME = new Set(["CLAUDECODE", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AWS_BEARER_TOKEN_BEDROCK"]);
// spawn の直前にもう一度落とす物。CLAUDE_CODE_ は SDK 自身が足す物（CLAUDE_CODE_ENTRYPOINT など）が在るので、ここでは鍵だけを見る。
const KEY_PREFIX = ["ANTHROPIC_", "CODEX_", "OPENAI_"];
const KEY_PREFIX_CC = ["CLAUDE_CODE_USE_"];   // 別の提供元（Bedrock・Vertex など）へ切り替える物
const KEY_NAME = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AWS_BEARER_TOKEN_BEDROCK"]);

const dropped = (name: string) => DROP_NAME.has(name) || DROP_PREFIX.some((p) => name.startsWith(p));

// options.env に渡す環境。SDK は options.env で子の環境を丸ごと置き換える（process.env と混ぜない）。
// add（TurnSpec.env）で足せるのは SAN_ で始まる名前だけ（ほかは落とす）。
export function childEnv(parent: Record<string, string | undefined>, add: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) if (v !== undefined && !dropped(k)) out[k] = v;
  for (const [k, v] of Object.entries(add)) if (k.startsWith("SAN_")) out[k] = v;
  return out;
}

// spawn が受けた環境から、鍵になる物をもう一度落とす（SDK が何かを足しても鍵は通さない）。
export function scrubKeys(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || KEY_NAME.has(k) || [...KEY_PREFIX, ...KEY_PREFIX_CC].some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  return out;
}
