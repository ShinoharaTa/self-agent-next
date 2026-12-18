// 要約（docs/design/discord.md §5・§1.1 の「基盤の返事」。K7）。ターンの最後の返事から <san-summary> の囲いを取り出して digest にし、
// 機械の控え（道具の回数・変えたファイルの数・掛かった時間・全文の字数）を台帳の事象から数えて添える。
// - 短い返事（SHORT_MAX 字以下）は、囲いが在っても囲いの印だけ外した全文（§1.1）
// - 長い返事は、最後の返事の最後の閉じた囲い（コードの中は見ない）。中が空・閉じた囲いが無ければ、頭から HEAD 字を取って印を付ける。
//   囲いの中は上限の字数で切って印を付ける
// - 作るのはターンが result で終わった時だけ（質問・承認・誤りは要約しない）
// - 本文の行（lines）は書き換えない。全文は san read で見る
import type { Ctx } from "./store.ts";

export const SUMMARY_OPEN = "<san-summary>";
export const SUMMARY_CLOSE = "</san-summary>";
export const SUMMARY_MAX = 600;   // 囲いの中の上限
export const SHORT_MAX = 600;     // これ以下の返事は全文（§1.1）
export const HEAD = 600;          // 囲いが無い長い返事から取る字数
export const CUT_MARK = "…［切った］";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export type Digest = {
  text: string;
  source: "summary" | "full" | "head";   // 囲いの中 / 短い返事の全文 / 長い返事の頭
  cut: boolean;
  tools: number;     // 道具の呼び出しの数（下請けの中は数えない。失敗を含む）
  failed: number;    // そのうち失敗した数
  files: number;     // 成功した Edit・Write・MultiEdit・NotebookEdit の先の数（重ねない）
  ms: number;        // 走り出してから終わるまで
  chars: number;     // 最後の返事の全文の字数
  secret: string[];  // 許された secret の読み出しの先（パスの最後の名前まで）
};

function chars(s: string): number {
  return [...s].length;
}

function head(s: string, n: number): string {
  return [...s].slice(0, n).join("");
}

// コードの塊（``` の中）とインラインのコード（`…`）を同じ長さの空白に替える（位置は変えない）。中の囲いは説明なので見ない
function blankCode(s: string): string {
  const blank = (m: string): string => m.replace(/[^\n]/g, " ");
  return s.replace(/```[\s\S]*?(?:```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
}

// 最後の閉じた囲い（開き・閉じの位置）。開きと閉じは入れ子でも組にし、閉じの位置が一番後ろの組を取る。無ければ null
function lastEnclosure(reply: string): { open: number; close: number } | null {
  const code = blankCode(reply);
  const marks: { at: number; open: boolean }[] = [];
  for (let i = code.indexOf(SUMMARY_OPEN); i >= 0; i = code.indexOf(SUMMARY_OPEN, i + 1)) marks.push({ at: i, open: true });
  for (let i = code.indexOf(SUMMARY_CLOSE); i >= 0; i = code.indexOf(SUMMARY_CLOSE, i + 1)) marks.push({ at: i, open: false });
  marks.sort((a, b) => a.at - b.at);
  const stack: number[] = [];
  let best: { open: number; close: number } | null = null;
  for (const m of marks) {
    if (m.open) stack.push(m.at);
    else if (stack.length > 0) best = { open: stack.pop()!, close: m.at };
  }
  return best;
}

function stripMarks(s: string): string {
  return s.split(SUMMARY_OPEN).join("").split(SUMMARY_CLOSE).join("");
}

// 最後の返事から囲いの中を取り出す。無い・空なら null。中に残った印は外す
export function extractSummary(reply: string): string | null {
  const e = lastEnclosure(reply);
  if (!e) return null;
  const body = stripMarks(reply.slice(e.open + SUMMARY_OPEN.length, e.close)).trim();
  return body === "" ? null : body;
}

// 返事 → digest の文と出どころ。短い返事（SHORT_MAX 字以下）は、囲いが在っても囲いの印だけ外した全文（§1.1）
export function summarize(reply: string): Pick<Digest, "text" | "source" | "cut"> {
  const e = lastEnclosure(reply);
  const r = (e ? reply.slice(0, e.open) + reply.slice(e.open + SUMMARY_OPEN.length, e.close) + reply.slice(e.close + SUMMARY_CLOSE.length) : reply).trim();
  if (chars(r) <= SHORT_MAX) return { text: r, source: "full", cut: false };
  const s = extractSummary(reply);
  if (s !== null) return chars(s) > SUMMARY_MAX ? { text: head(s, SUMMARY_MAX) + CUT_MARK, source: "summary", cut: true } : { text: s, source: "summary", cut: false };
  return { text: head(r, HEAD) + CUT_MARK, source: "head", cut: true };
}

// 台帳の事象から数えて digest を作る（ターンの終わりに 1 回）
export function makeDigest(ctx: Ctx, turnId: string, reply: string, startedAt: number | null): Digest {
  const tools = ctx.db.prepare("SELECT body FROM lines WHERE turn_id = ? AND kind = 'tool'").all(turnId) as { body: string }[];
  const files = new Set<string>();
  let failed = 0;
  for (const t of tools) {
    const b = JSON.parse(t.body) as { name?: unknown; summary?: unknown; ok?: unknown };
    if (b.ok === false) failed++;
    else if (typeof b.name === "string" && EDIT_TOOLS.has(b.name) && typeof b.summary === "string" && b.summary) files.add(b.summary);
  }
  // 許した secret の読み出し。kinds（承認の時の型の全部）に secret が在る物。kinds の無い古い行は代表の型（rule）で見る
  const secrets = ctx.db.prepare(
    `SELECT tool, input FROM approvals WHERE turn_id = ? AND status = 'allowed'
       AND (CASE WHEN kinds IS NULL THEN rule = 'secret' ELSE EXISTS (SELECT 1 FROM json_each(approvals.kinds) WHERE value = 'secret') END)
     ORDER BY created_at, rowid`,
  ).all(turnId) as { tool: string; input: string }[];
  const secret = secrets.map((a) => {
    const i = JSON.parse(a.input) as Record<string, unknown>;
    const p = i.file_path ?? i.notebook_path ?? i.path ?? i.pattern;
    return typeof p === "string" && p ? (p.split("/").filter(Boolean).at(-1) ?? a.tool) : a.tool;
  });
  return {
    ...summarize(reply),
    tools: tools.length, failed, files: files.size, ms: startedAt === null ? 0 : Math.max(0, ctx.clock.now() - startedAt), chars: chars(reply),
    secret: [...new Set(secret)],
  };
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : `${Math.round(s / 60)} 分`;
}

// 機械の控えの 1 行（§1.3 の見本: 道具 14 回・変更 2・3 分・全文 2,840 字）
export function digestStats(d: Digest): string {
  return `道具 ${d.tools} 回${d.failed ? `（失敗 ${d.failed}）` : ""}・変更 ${d.files}・${duration(d.ms)}・全文 ${d.chars.toLocaleString("en-US")} 字`;
}

// 台帳の JSON → Digest。形が違えば null
export function parseDigest(raw: string | null): Digest | null {
  if (!raw) return null;
  try {
    const d = JSON.parse(raw) as Digest;
    return typeof d.text === "string" && typeof d.tools === "number" ? d : null;
  } catch {
    return null;
  }
}
