// git 管理下のファイルから、トークン・ID・個人情報らしい物を探す。
// 見つけたらファイル名と行番号だけを出し（値は出さない）、exit 1 で終わる。
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SECRET_PATTERNS, secretAllowed } from "../src/lib/secret-patterns.ts";

// 当たっても良い値（当たった文字列そのもの）。増やすときは理由を横に書く。
const ALLOW: string[] = [
  "probe@example.invalid", // scripts/probe/claude-auto-mode.ts: 一時の git のリポジトリに置く偽のメール（.invalid はどこにも届かない）
];

// 検査しないファイル（root からの相対パス）。
const SKIP_FILES: string[] = [
  "package-lock.json", // npm が作る。integrity の base64 に長い数字の並びが出て誤って当たる
];

// 長い行はこの長さで切り、境目を OVERLAP だけ重ねて検査する。
const CHUNK = 2000;
const OVERLAP = 200;

function hasSecret(text: string): boolean {
  for (const pattern of SECRET_PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags + "g");
    for (const m of text.matchAll(global)) {
      if (!secretAllowed(m[0], text.charAt(m.index + m[0].length), ALLOW)) return true;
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
