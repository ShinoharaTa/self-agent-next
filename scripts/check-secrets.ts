// git 管理下のファイルから、トークン・ID・個人情報らしい物を探す。
// 見つけたらファイル名と行番号だけを出し（値は出さない）、exit 1 で終わる。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// 当たっても良い値（当たった文字列そのもの）。増やすときは理由を横に書く。
const ALLOW: string[] = [];

// 検査しないファイル（root からの相対パス）。
const SKIP_FILES: string[] = [
  "package-lock.json", // npm が作る。integrity の base64 に長い数字の並びが出て誤って当たる
];

const PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}/, // OpenAI / Anthropic などの API キー
  /\bgh[pos]_[A-Za-z0-9]{20,}/, // GitHub のトークン
  /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/i, // Discord の Webhook URL
  /\b[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,}/, // Discord Bot トークンの形
  /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY-----/, // 秘密鍵
  /(?<![\w.])\d{17,20}(?![\w.])/, // 17〜20 桁の数字だけの ID（Discord など）
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/i, // tailnet のホスト名
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, // メールアドレス
];

function isAllowed(value: string): boolean {
  if (ALLOW.includes(value)) return true;
  // GitHub などの noreply アドレスは公開してよい
  return value.includes("@") && /noreply/i.test(value);
}

// 当たった行の番号（1 始まり）を返す。
export function findSecretLines(text: string): number[] {
  const lines = text.split("\n");
  const hits: number[] = [];
  lines.forEach((line, i) => {
    for (const pattern of PATTERNS) {
      const global = new RegExp(pattern.source, pattern.flags + "g");
      for (const m of line.matchAll(global)) {
        if (!isAllowed(m[0])) {
          hits.push(i + 1);
          return;
        }
      }
    }
  });
  return hits;
}

export type Hit = { file: string; line: number };

// root からの相対パスの一覧を検査する。中身に NUL を含むファイル（バイナリ）は飛ばす。
export function scanFiles(root: string, files: string[]): Hit[] {
  const hits: Hit[] = [];
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    if (text.includes("\0")) continue;
    for (const line of findSecretLines(text)) hits.push({ file, line });
  }
  return hits;
}

function main(): void {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((f) => f !== "" && !SKIP_FILES.includes(f));
  const hits = scanFiles(root, files);
  for (const hit of hits) console.log(`${hit.file}:${hit.line}`);
  if (hits.length > 0) {
    console.error(`check-secrets: ${hits.length} 件。値は出していない。該当の行を確かめる`);
    process.exit(1);
  }
  console.log(`check-secrets: ${files.length} ファイル、該当なし`);
}

if (import.meta.main) main();
