// トークン・ID・個人情報らしい物の型（scripts/check-secrets.ts と出口の関数 src/outlet/outlet.ts で共有。docs/design/discord.md §5）。
// どのパターンも、連続した文字の途中から始めない（前の文字を見る）ことで、長い行でも後戻りが増えないようにする。
export const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![\w-])sk-[A-Za-z0-9_-]{20,}/, // OpenAI / Anthropic などの API キー
  /(?<!\w)(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/, // GitHub のトークン
  /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/i, // Discord の Webhook URL
  /(?<![\w-])[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/, // Discord Bot トークンの形
  /(?<![\w-])tskey-[A-Za-z0-9-]{10,}/, // Tailscale の鍵
  /(?<![\w-])GOCSPX-[\w-]{10,}/, // Google の OAuth クライアントの秘密
  /(?<![\w-])AIza[\w-]{35}/, // Google の API キー
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/, // AWS のアクセスキー
  /(?<![\w-])xox[abprs]-[A-Za-z0-9-]{10,}/, // Slack のトークン
  /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----/, // 秘密鍵（PGP を含む）
  /(?<!\d|\d\.)\d{17,20}(?!\d|\.\d)/, // 17〜20 桁の数字だけの ID（Discord など）。小数は除く
  /(?<![a-z0-9.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/i, // tailnet のホスト名
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/, // メールアドレスの候補（secretAllowed で絞る）
];

const EMAIL_ALLOW_DOMAINS = ["users.noreply.github.com"];
const EMAIL_ALLOW = ["noreply@anthropic.com"];

// 当たった値でも秘密でない物か。allow は当たってよい値そのもの。after は当たった値の直後の 1 字。
export function secretAllowed(value: string, after: string, allow: readonly string[] = []): boolean {
  if (allow.includes(value)) return true;
  if (!/^[A-Za-z0-9._%+-]+@/.test(value)) return false;
  const [local, domain] = value.split("@") as [string, string];
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  if (!/^[A-Za-z]{2,}$/.test(tld)) return true; // pkg@1.2.3 のような版の指定
  if (/^\d+(?:\.\d+)?x\./.test(domain)) return true; // icon@2x.png のような画像の倍率
  if (local === "git" && after === ":") return true; // git@github.com:owner/repo
  if (EMAIL_ALLOW.includes(value.toLowerCase())) return true;
  return EMAIL_ALLOW_DOMAINS.includes(domain.toLowerCase());
}
