// 口のログ・誤りの文から、Bot のトークン・webhook の URL・interaction の token・PIN の欄を伏せる（docs/design/discord.md §4 の「ログに出さない」・§6）。
// 口の中で外へ出す文（console・投げる Error の message）は全部これを通す。
// 出口の関数（§5。秘密らしい文字列の検査）は D4 の物で、これとは別。

export const MASK = "[伏せ]";

// webhook の実行・interaction の応答の道（/webhooks/<id>/<token>・/interactions/<id>/<token>）は id と token の両方を伏せる
const TOKEN_PATH = /\/(webhooks|interactions)\/[^/?#\s"']+\/[^/?#\s"']+/gi;
// Authorization の値
const AUTH = /\b(Bot|Bearer)\s+[^\s"',]+/g;
// JSON の中の "token": "…"（identify の本文・webhook の作成の応答など）
const JSON_TOKEN = /"token"\s*:\s*"(?:[^"\\]|\\.)*"/g;
// JSON の中の "pin": "…" と、modal の PIN の欄（"custom_id":"pin" の後ろの "value": "…"）（D8。PIN は口のどこにも残さない）
const JSON_PIN = /"pin"\s*:\s*"(?:[^"\\]|\\.)*"/g;
const MODAL_PIN = /("custom_id"\s*:\s*"pin"[^{}]*?"value"\s*:\s*)"(?:[^"\\]|\\.)*"/g;
const MODAL_PIN_BEFORE = /("value"\s*:\s*)"(?:[^"\\]|\\.)*"(?=[^{}]*"custom_id"\s*:\s*"pin")/g;

// secrets に渡した文字列（トークンなど）は、在れば全部伏せる。短すぎる物（8 字未満）は誤って普通の語を伏せるので使わない。
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join(MASK);
  return out.replace(TOKEN_PATH, (_m, kind: string) => `/${kind}/${MASK}/${MASK}`).replace(AUTH, (_m, kind: string) => `${kind} ${MASK}`)
    .replace(JSON_TOKEN, `"token":"${MASK}"`).replace(JSON_PIN, `"pin":"${MASK}"`).replace(MODAL_PIN, `$1"${MASK}"`)
    .replace(MODAL_PIN_BEFORE, `$1"${MASK}"`);
}
