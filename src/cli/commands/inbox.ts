// inbox（A4）と ack（A5）。
import { approvalLines, type Approval } from "./approval.ts";
import { block, clip, emit, enc, paint, parse, type Cmd } from "./common.ts";

type Notice = {
  id: string; kind: string; body: string; due_at: number | null;
  session: { id: string; title: string; project: { name: string } } | null;
  approval?: Approval;
};

const KIND: Record<string, string> = {
  approval: "承認", question: "質問", failed: "失敗", interrupted: "中断", done: "完了", signin_expiry: "サインイン", pin: "PIN",
};

function noticeLines(c: Cmd, n: Notice): string[] {
  const kind = KIND[n.kind] ?? n.kind;
  const head = n.kind === "approval" || n.kind === "question" ? paint(c, "yellow", kind) : n.kind === "failed" ? paint(c, "red", kind) : kind;
  const out = [`${head} ${n.session ? clip(n.session.title, 24) : ""}`.trimEnd()];
  if (n.approval) {
    const a = n.approval;
    if (a.status === "pending") {
      // 待っている承認は全文（id は approve・deny・answer に渡す）
      out.push(...approvalLines(c, a, "  "));
    } else {
      // 決まった後は 1 行に切り、片付ける知らせの id と、全文を見る命令を出す
      out.push(`  ${clip(a.summary, 36)}`, `  ${n.id} ${a.status}`, paint(c, "dim", `  全文: san approval show ${a.id}`));
    }
  } else {
    out.push(...block(n.body, "  ", c.width));
    out.push(`  ${n.id}`);
  }
  return out;
}

export async function inbox(c: Cmd, args: string[]): Promise<void> {
  parse(args, {}, { min: 0, max: 0, usage: "san inbox" });
  const r = await c.client.call<{ waiting: Notice[]; info: Notice[] }>("GET", "/api/inbox");
  emit(c, r, () => {
    if (r.waiting.length === 0 && r.info.length === 0) return ["あなたの番は無い"];
    return [...r.waiting, ...r.info].flatMap((n) => noticeLines(c, n));
  });
}

export async function ack(c: Cmd, args: string[]): Promise<void> {
  const { positionals } = parse(args, {}, { min: 1, max: 1, usage: "san ack <notice>" });
  const id = positionals[0]!;
  await c.client.call("POST", `/api/notices/${enc(id)}/ack`, {});
  emit(c, { id, acked: true }, () => [`片付けた ${id}`]);
}
