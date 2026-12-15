// approve・deny・answer（A18。answer は問いを A17 で読んでから）。印の在る所からは使えない（san.ts が先に断る）。
import { clip, emit, enc, paint, parse, UsageError, type Cmd } from "./common.ts";

type Approval = { id: string; kind: string; summary: string; danger: boolean; status: string; questions?: { question: string }[] };

const STATUS: Record<string, string> = { allowed: "許可した", denied: "拒否した", expired: "時間切れ", cancelled: "取り消し" };

function done(c: Cmd, a: Approval): void {
  emit(c, a, () => [`${STATUS[a.status] ?? a.status} ${a.id}`, `  ${clip(a.summary, 36)}`]);
}

export async function approve(c: Cmd, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { danger: { type: "boolean" } }, { min: 1, max: 1, usage: "san approve <id> [--danger]" });
  // 危険の印の在る承認は --danger（= confirm:true）が無いと 409 confirm_required
  const a = await c.client.call<Approval>("POST", `/api/approvals/${enc(positionals[0]!)}/decision`, { behavior: "allow", ...(values.danger ? { confirm: true } : {}) });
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
