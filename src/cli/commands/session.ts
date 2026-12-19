// session list（A9）・new（A10）・show（A11）、send（A13）・stop（A14）・continue（A15）・retry cancel（A16）。
import { approvalLines, type Approval } from "./approval.ts";
import { digestStats, type Digest } from "../../core/digest.ts";
import { block, clip, emit, enc, findProject, hhmm, paint, parse, UsageError, type Cmd } from "./common.ts";

type Session = {
  id: string; title: string; project: { id: string; name: string }; runtime: string;
  status: string; display: string; detail: string | null; status_at: number;
  last_line: { kind: string; body: unknown } | null; pending_approvals: number; retry_due_at?: number;
};
type Turn = { id: string; status: string; attempt: number; retry_due_at: number | null; error_kind: string | null; digest?: Digest | null };

const DISPLAY: Record<string, string> = {
  your_turn: "あなたの番", running: "実行中", quota_wait: "利用枠待ち", failed: "失敗", idle: "待機", offline: "オフライン",
};
const DETAIL: Record<string, string> = {
  approval: "承認", question: "質問", expired: "時間切れ", failed: "失敗", interrupted: "中断", done: "完了", running: "実行中", queued: "順番待ち",
};

export function displayOf(c: Cmd, s: Pick<Session, "display" | "detail" | "retry_due_at">): string {
  let t = DISPLAY[s.display] ?? s.display;
  if (s.display === "quota_wait" && s.retry_due_at) t += ` ${hhmm(s.retry_due_at)}ごろ`;
  else if (s.detail && s.display !== "idle" && DETAIL[s.detail] && DETAIL[s.detail] !== t) t += `・${DETAIL[s.detail]}`;
  const color = s.display === "your_turn" ? "yellow" : s.display === "failed" ? "red" : s.display === "running" ? "green" : null;
  return color ? paint(c, color, t) : t;
}

// ターンの要約（discord.md §5）。頭は「≡ 」。全文は san read
export function digestLines(c: Cmd, d: Digest, indent = ""): string[] {
  const src = d.source === "summary" ? "要約" : d.source === "full" ? "返事の全文" : "返事の頭";
  return [
    `${indent}${paint(c, "bold", `${src}${d.secret.length ? "・秘密の置き場を読んだ" : ""}`)}`,
    ...block(d.text, `${indent}≡ `, c.width),
    paint(c, "dim", `${indent}${digestStats(d)}`),
  ];
}

function sessionLines(c: Cmd, s: Session): string[] {
  return [`${clip(s.title, 24)} ${s.id}`, `  ${clip(s.project.name, 14)} ${displayOf(c, s)}`];
}

export async function session(c: Cmd, args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "list") {
    parse(rest, {}, { min: 0, max: 0, usage: "san session list" });
    const list = await c.client.call<Session[]>("GET", "/api/sessions");
    emit(c, list, () => (list.length === 0 ? ["セッションは無い"] : list.flatMap((s) => sessionLines(c, s))));
  } else if (sub === "new") {
    const { values, positionals } = parse(rest, { message: { type: "string", short: "m" } }, { min: 1, max: 1, usage: "san session new <project> [-m 文]" });
    const p = await findProject(c, positionals[0]!);
    const text = typeof values.message === "string" && values.message.trim() !== "" ? values.message : undefined;
    const r = await c.client.call<{ session: Session; turn?: Turn }>("POST", "/api/sessions", { project_id: p.id, ...(text === undefined ? {} : { text }) });
    emit(c, r, () => ["作った", ...sessionLines(c, r.session)]);
  } else if (sub === "show") {
    const { positionals } = parse(rest, {}, { min: 1, max: 1, usage: "san session show <id>" });
    const r = await c.client.call<{ session: Session; approvals: Approval[]; turn?: Turn }>("GET", `/api/sessions/${enc(positionals[0]!)}`);
    emit(c, r, () => {
      const out = sessionLines(c, r.session);
      if (r.turn) out.push(`  ターン ${r.turn.status}${r.turn.attempt > 1 ? ` ${r.turn.attempt}回目` : ""}${r.turn.error_kind ? ` ${r.turn.error_kind}` : ""}`);
      if (r.turn?.digest) out.push(...digestLines(c, r.turn.digest, "  "));
      for (const a of r.approvals) out.push(...approvalLines(c, a, "  "));
      return out;
    });
  } else {
    throw new UsageError("使い方: san session list|new <project> [-m 文]|show <id>");
  }
}

export async function send(c: Cmd, args: string[]): Promise<void> {
  const { positionals } = parse(args, {}, { min: 2, usage: "san send <session> <文>" });
  const text = positionals.slice(1).join(" ");
  if (text.trim() === "") throw new UsageError("使い方: san send <session> <文>");
  const r = await c.client.call<{ turn: Turn }>("POST", `/api/sessions/${enc(positionals[0]!)}/messages`, { text });
  emit(c, r, () => [`送った ${r.turn.id} ${r.turn.status}`]);
}

// 本文の無い POST（stop・continue・retry cancel）。
async function post<T>(c: Cmd, args: string[], usage: string, path: (id: string) => string): Promise<{ id: string; r: T }> {
  const { positionals } = parse(args, {}, { min: 1, max: 1, usage });
  const id = positionals[0]!;
  return { id, r: await c.client.call<T>("POST", path(enc(id)), {}) };
}

export async function stop(c: Cmd, args: string[]): Promise<void> {
  const { r } = await post<{ session: Session }>(c, args, "san stop <session>", (id) => `/api/sessions/${id}/stop`);
  emit(c, r, () => [`止めた ${r.session.id}`, `  ${displayOf(c, r.session)}`]);
}

export async function cont(c: Cmd, args: string[]): Promise<void> {
  const { r } = await post<{ turn: Turn }>(c, args, "san continue <session>", (id) => `/api/sessions/${id}/continue`);
  emit(c, r, () => [`続けた ${r.turn.id} ${r.turn.status}`]);
}

export async function retry(c: Cmd, args: string[]): Promise<void> {
  if (args[0] !== "cancel") throw new UsageError("使い方: san retry cancel <session>");
  const { r } = await post<{ session: Session }>(c, args.slice(1), "san retry cancel <session>", (id) => `/api/sessions/${id}/cancel-retry`);
  emit(c, r, () => [`やり直さない ${r.session.id}`, `  ${displayOf(c, r.session)}`]);
}
