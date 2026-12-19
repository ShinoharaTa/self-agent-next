// 副コマンドが共有する物: 文脈（Cmd）・引数の読み方・出力（人向けの短い行 / --json）・色（TTY のときだけ）。
// 人向けの行はスマホの SSH（幅 40 字ほど）で読めるよう、1 行を短く、要点だけにする。
import { parseArgs, type ParseArgsConfig } from "node:util";
import type { Client } from "../client.ts";

export type Io = { out(s: string): void; err(s: string): void };

export type Cmd = {
  client: Client;
  io: Io;
  json: boolean;        // 機械向け（JSON を 1 行で出す）
  color: boolean;       // 色を付ける（TTY で、NO_COLOR が無いとき）
  signal: AbortSignal;  // SIGINT（待つ命令が静かに終わる）
  retryMs: number;      // read --follow の繋ぎ直しの最初の間（失敗のたびに倍）
  width: number;        // 折り返す幅（TTY の桁数。0 = 折り返さない）
  readSecret?: (prompt: string) => Promise<string>;   // 端末から字を出さずに読む（san pin set。端末でない時は無い）
};

// 使い方の誤り（終了コード 2）。
export class UsageError extends Error {}

type Options = NonNullable<ParseArgsConfig["options"]>;

// 引数を読む。知らないオプション・足りない引数は UsageError。
export function parse<O extends Options>(args: string[], options: O, positionals: { min: number; max?: number; usage: string }) {
  // -m=値 は parseArgs が「=値」を値に取るので断る（- で始まる値は --message=-x の形で渡す）
  const dd = args.indexOf("--");
  const bad = (dd < 0 ? args : args.slice(0, dd)).find((a) => /^-[A-Za-z]=/.test(a));
  if (bad) throw new UsageError(`${bad.slice(0, 2)}=値 の形は使えない（- で始まる値は --message=-x の形で）\n使い方: ${positionals.usage}`);
  let r;
  try {
    r = parseArgs({ args, options: { json: { type: "boolean" }, ...options }, allowPositionals: true, strict: true });
  } catch (e) {
    throw new UsageError(`${e instanceof Error ? e.message.split("\n")[0] : String(e)}\n使い方: ${positionals.usage}`);
  }
  const n = r.positionals.length;
  if (n < positionals.min || (positionals.max !== undefined && n > positionals.max)) throw new UsageError(`使い方: ${positionals.usage}`);
  return r as { values: { json?: boolean } & Record<string, string | boolean | undefined>; positionals: string[] };
}

// 結果を出す。--json なら値を 1 行の JSON、ほかは人向けの行。
export function emit(c: Cmd, value: unknown, human: () => string[]): void {
  if (c.json) c.io.out(JSON.stringify(value ?? null));
  else for (const l of human()) c.io.out(l);
}

const CODES = { red: 31, green: 32, yellow: 33, dim: 2, bold: 1 } as const;

export function paint(c: Cmd, color: keyof typeof CODES, s: string): string {
  return c.color ? `\x1b[${CODES[color]}m${s}\x1b[0m` : s;
}

// 端末の表示を書き換える・向きを変える・見えない文字: C0・DEL・C1・ソフトハイフン・幅の無い文字と向きの印・双方向の埋め込みと上書き・分離・BOM。web/app.js の HIDDEN と同じ範囲。
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

// 見える形に直す。multiline なら改行とタブを残し、ほかは改行を ⏎・タブを空白に。残りは <U+XXXX>。
export function visible(s: unknown, multiline = false): string {
  return String(s ?? "").replace(/\r\n/g, "\n").replace(HIDDEN, (ch) => {
    if (ch === "\n") return multiline ? ch : "⏎";
    if (ch === "\t") return multiline ? ch : " ";
    return `<U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`;
  });
}

// 1 行にして（制御文字は見える形に）max 字で切る。切ってよいのは一覧の見出しだけ。
export function clip(s: unknown, max = 38): string {
  const t = visible(s).trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

// 端末の桁（全角は 2 と数える。目安）。
function cols(ch: string): number {
  return ch.codePointAt(0)! > 0xff ? 2 : 1;
}

// 本文を切らずに出す形: 改行ごと・幅ごとに分け、どの行の頭にも prefix を付ける（別の発言者の行を偽れない）。
// rest は 2 行目からの頭（既定は prefix と同じ）。width が 0 なら幅では分けない。
export function block(text: unknown, prefix: string, width: number, rest = prefix): string[] {
  const out: string[] = [];
  for (const raw of visible(text, true).split("\n")) {
    const line = raw.replace(/\t/g, "  ");
    const head = out.length === 0 ? prefix : rest;
    const room = width > 0 ? Math.max(width - [...head].reduce((n, ch) => n + cols(ch), 0), 10) : Infinity;
    let cur = "";
    let w = 0;
    for (const ch of line) {
      if (w + cols(ch) > room) {
        out.push((out.length === 0 ? prefix : rest) + cur);
        cur = "";
        w = 0;
      }
      cur += ch;
      w += cols(ch);
    }
    out.push((out.length === 0 ? prefix : rest) + cur);
  }
  return out;
}

// 時刻（ms）を HH:MM に（機械の時刻帯）。
export function hhmm(ms: number | null | undefined): string {
  if (typeof ms !== "number") return "-";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// 残り時間（Server の今で数える）。
export function left(c: Cmd, due: number | null | undefined): string {
  if (typeof due !== "number") return "";
  const ms = due - c.client.serverNow;
  if (ms <= 0) return "切れた";
  const min = Math.ceil(ms / 60_000);
  return min >= 60 ? `残り ${Math.floor(min / 60)}時間${min % 60}分` : `残り ${min}分`;
}

// 名前か id でプロジェクトを引く（A6）。無ければ 1 行の理由で失敗。
export async function findProject(c: Cmd, key: string): Promise<{ id: string; name: string; path: string; policy: unknown }> {
  const list = await c.client.call<{ id: string; name: string; path: string; policy: unknown }[]>("GET", "/api/projects");
  const p = list.find((x) => x.name === key) ?? list.find((x) => x.id === key);
  if (!p) throw new NotFound(`プロジェクト ${clip(key, 30)} が無い`);
  return p;
}

// 手元で分かった「無い」（終了コード 1）。
export class NotFound extends Error {}

export function enc(id: string): string {
  return encodeURIComponent(id);
}
