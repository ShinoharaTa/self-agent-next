// git 管理下のファイルから、トークン・ID・個人情報らしい物を探す。
// 見つけたらファイル名と行番号だけを出し（値は出さない）、exit 1 で終わる。
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 当たっても良い値（当たった文字列そのもの）。増やすときは理由を横に書く。
const ALLOW: string[] = [
  "probe@example.invalid", // scripts/probe/claude-auto-mode.ts: 一時の git のリポジトリに置く偽のメール（.invalid はどこにも届かない）
];

// 検査しないファイル（root からの相対パス）。
const SKIP_FILES: string[] = [
  "package-lock.json", // npm が作る。integrity の base64 に長い数字の並びが出て誤って当たる
];

// どのパターンも、連続した文字の途中から始めない（前の文字を見る）ことで、長い行でも後戻りが増えないようにする。
const PATTERNS: RegExp[] = [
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
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/, // メールアドレスの候補（isAllowed で絞る）
];

// 長い行はこの長さで切り、境目を OVERLAP だけ重ねて検査する。
const CHUNK = 2000;
const OVERLAP = 200;

const EMAIL_ALLOW_DOMAINS = ["users.noreply.github.com"];
const EMAIL_ALLOW = ["noreply@anthropic.com"];

function isAllowed(value: string, after: string): boolean {
  if (ALLOW.includes(value)) return true;
  if (!/^[A-Za-z0-9._%+-]+@/.test(value)) return false;
  const [local, domain] = value.split("@") as [string, string];
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  if (!/^[A-Za-z]{2,}$/.test(tld)) return true; // pkg@1.2.3 のような版の指定
  if (/^\d+(?:\.\d+)?x\./.test(domain)) return true; // icon@2x.png のような画像の倍率
  if (local === "git" && after === ":") return true; // git@github.com:owner/repo
  if (EMAIL_ALLOW.includes(value.toLowerCase())) return true;
  return EMAIL_ALLOW_DOMAINS.includes(domain.toLowerCase());
}

function hasSecret(text: string): boolean {
  for (const pattern of PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags + "g");
    for (const m of text.matchAll(global)) {
      if (!isAllowed(m[0], text.charAt(m.index + m[0].length))) return true;
    }
  }
  return false;
}

function lineHasSecret(line: string): boolean {
  if (line.length <= CHUNK) return hasSecret(line);
  for (let start = 0; start < line.length; start += CHUNK - OVERLAP) {
    if (hasSecret(line.slice(start, start + CHUNK))) return true;
  }
  return false;
}

// 当たった行の番号（1 始まり）を返す。
export function findSecretLines(text: string): number[] {
  const hits: number[] = [];
  text.split("\n").forEach((line, i) => {
    if (lineHasSecret(line)) hits.push(i + 1);
  });
  return hits;
}

export type Hit = { file: string; line: number };

// root からの相対パスの一覧を検査する。
// シンボリックリンク・ディレクトリ（submodule）・作業ツリーに無いファイル・バイナリ（NUL を含む）は飛ばして数える。
export function scanFiles(root: string, files: string[]): { hits: Hit[]; skipped: number } {
  const hits: Hit[] = [];
  let skipped = 0;
  for (const file of files) {
    const path = join(root, file);
    let text: string;
    try {
      if (!lstatSync(path).isFile()) {
        skipped++;
        continue;
      }
      text = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      skipped++;
      continue;
    }
    if (text.includes("\0")) {
      skipped++;
      continue;
    }
    for (const line of findSecretLines(text)) hits.push({ file, line });
  }
  return { hits, skipped };
}

function main(): void {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((f) => f !== "" && !SKIP_FILES.includes(f));
  const { hits, skipped } = scanFiles(root, files);
  for (const hit of hits) console.log(`${hit.file}:${hit.line}`);
  if (hits.length > 0) {
    console.error(`check-secrets: ${hits.length} 件（飛ばした ${skipped} ファイル）。値は出していない。該当の行を確かめる`);
    process.exit(1);
  }
  console.log(`check-secrets: ${files.length} ファイル、該当なし（飛ばした ${skipped} ファイル）`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
