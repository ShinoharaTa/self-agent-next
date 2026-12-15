// approval show（A17）・approve・deny・answer（A18。answer は問いを A17 で読んでから）。
// 承認系（approve・deny・answer）は印の在る所から使えない（san.ts が先に断る）。
// 待っている承認は、命令の全文（Bash は命令、Edit・Write は先のパスと変更の要約）を切らずに出す。approve は決める前に必ず出す（--json 以外）。
import { block, clip, emit, enc, left, paint, parse, UsageError, type Cmd } from "./common.ts";

export type Approval = {
  id: string; kind: string; session_id: string; tool: string; summary: string; input: Record<string, unknown>;
  questions?: { question: string; options?: { label: string }[] }[];
  rule: string; danger: boolean; status: string; expires_at: number | null;
};

const STATUS: Record<string, string> = { pending: "待ち", allowed: "許可した", denied: "拒否した", expired: "時間切れ", cancelled: "取り消し" };
const BAR = "  │ ";

function lineCount(v: unknown): number {
  return typeof v === "string" ? v.split("\n").length : 0;
}

// 承認の全文。危険の印と rule も。indent は全部の行の頭（幅はその分を引いて折り返す）。
export function approvalLines(c: Cmd, a: Approval, indent = ""): string[] {
  return lines(c, a, c.width > 0 ? Math.max(c.width - indent.length, 20) : 0).map((l) => indent + l);
}

function lines(c: Cmd, a: Approval, w: number): string[] {
  const head = `${a.kind === "question" ? "質問" : "承認"} ${a.id}`;
  const out = [`${head}${a.danger ? ` ${paint(c, "red", "危険")}` : ""} ${a.rule}`];
  out.push(`  ${STATUS[a.status] ?? a.status}${a.status === "pending" ? ` ${left(c, a.expires_at)}` : ""}`);
  const i = a.input ?? {};
  if (a.kind === "question") {
    for (const q of a.questions ?? []) {
      out.push(...block(q.question, BAR, w));
      for (const o of q.options ?? []) out.push(...block(o.label, "  │  - ", w, "  │    "));
    }
    return out;
  }
  out.push(`  ${clip(a.tool, 36)}`);
  if ((a.tool === "Bash" || a.tool === "Monitor") && typeof i.command === "string") {
    out.push(...block(i.command, BAR, w));
  } else if (typeof i.file_path === "string" || typeof i.notebook_path === "string") {
    out.push(...block(i.file_path ?? i.notebook_path, BAR, w));
    if (a.tool === "Write") out.push(`  書く ${lineCount(i.content)} 行`);
    else if (a.tool === "Edit") out.push(`  置き換え ${lineCount(i.old_string)} 行 → ${lineCount(i.new_string)} 行${i.replace_all === true ? "（全部）" : ""}`);
    else if (a.tool === "NotebookEdit") out.push(`  ${clip(i.edit_mode ?? "replace", 20)} ${lineCount(i.new_source)} 行`);
  } else {
    out.push(...block(JSON.stringify(i, null, 1), BAR, w));
  }
  return out;
}

export async function approval(c: Cmd, args: string[]): Promise<void> {
  if (args[0] !== "show") throw new UsageError("使い方: san approval show <id>");
  const { positionals } = parse(args.slice(1), {}, { min: 1, max: 1, usage: "san approval show <id>" });
  const a = await c.client.call<Approval>("GET", `/api/approvals/${enc(positionals[0]!)}`);
  emit(c, a, () => approvalLines(c, a));
}

function done(c: Cmd, a: Approval): void {
  emit(c, a, () => [`${STATUS[a.status] ?? a.status} ${a.id}`]);
}

export async function approve(c: Cmd, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { danger: { type: "boolean" } }, { min: 1, max: 1, usage: "san approve <id> [--danger]" });
  const id = positionals[0]!;
  // 何を許すかを、決める前に全文で出す
  if (!c.json) for (const l of approvalLines(c, await c.client.call<Approval>("GET", `/api/approvals/${enc(id)}`))) c.io.out(l);
  // 危険の印の在る承認は --danger（= confirm:true）が無いと 409 confirm_required
  const a = await c.client.call<Approval>("POST", `/api/approvals/${enc(id)}/decision`, { behavior: "allow", ...(values.danger ? { confirm: true } : {}) });
  done(c, a);
}

export async function deny(c: Cmd, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { message: { type: "string", short: "m" } }, { min: 1, max: 1, usage: "san deny <id> [-m 理由]" });
  const message = typeof values.message === "string" && values.message.trim() !== "" ? values.message : undefined;
  const a = await c.client.call<Approval>("POST", `/api/approvals/${enc(positionals[0]!)}/decision`, { behavior: "deny", ...(message === undefined ? {} : { message }) });
  done(c, a);
}

// 答えは問いの順に 1 つずつ（複数選びは「a, b」のように 1 つの文字列で）。
export async function answer(c: Cmd, args: string[]): Promise<void> {
  const usage = "san answer <id> <答え…>";
  const { positionals } = parse(args, {}, { min: 2, usage });
  const id = positionals[0]!;
  const given = positionals.slice(1);
  const q = await c.client.call<Approval>("GET", `/api/approvals/${enc(id)}`);
  if (q.kind !== "question") throw new UsageError(`${id} は質問でない（approve か deny を使う）`);
  const questions = q.questions ?? [];
  if (given.length !== questions.length) {
    throw new UsageError([`問いは ${questions.length} つ。答えを順に ${questions.length} つ渡す`, ...questions.map((x, i) => paint(c, "dim", `  ${i + 1}. ${clip(x.question, 34)}`))].join("\n"));
  }
  const answers = Object.fromEntries(questions.map((x, i) => [x.question, given[i]!]));
  const a = await c.client.call<Approval>("POST", `/api/approvals/${enc(id)}/decision`, { behavior: "allow", answers });
  done(c, a);
}
