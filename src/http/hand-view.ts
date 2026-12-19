// 右腕（via=hand）に渡す読みの形（docs/design/discord.md §2・§5・§6 の 2。D9a）。A4・A9・A11・A12 の via=hand はこちらを返す。
// 右腕が読めるのは、出口（src/outlet）を通した物だけ:
// - 行: 道具は名前と絞った 1 行（toolLine）・system は 1 行目（systemLine）・発言と返事は伏せた本文（HAND_TEXT_MAX で切る）
// - 秘密の置き場を読んだかもしれないターン（許した承認の型に secret。kinds の無い古い行は代表の型が secret・self・remote_destroy。
//   digest に secret の読み出しが在る）の発言と返事の本文・要約の文・知らせの本文（と知らせの中の題の写し）は渡さない（SECRET_WITHHELD。数だけ残す）。
//   知らせは、そのターンか、そのセッションの直近のターンが秘密のターンなら同じ扱い。道具と system の行は厳しい設定で伏せる
// - 承認は id・道具の名前・型の印だけ。入力・要約（命令の全文）は渡さない。承認の知らせの本文も要約なので決まった文に替える
// - 要約（digest）は伏せた本文と機械の控え。題は 1 行の出口
// - どの view も渡す欄を列挙する（cli の view に欄が足されても右腕には渡らない。test/http/hand.test.ts が差を固定する）
// 生の行（JSON の本文そのもの）・承認の input・秘密を読んだターンの本文・Server の名前と id・パス・許可の組は、via=hand のどの読みにも載らない。
import type { ApprovalRow } from "../approvals/gate.ts";
import { parseDigest } from "../core/digest.ts";
import type { NoticeRow } from "../core/notices.ts";
import type { SessionView } from "../core/sessions.ts";
import { lastTurn, type Ctx, type LineRow, type TurnRow } from "../core/store.ts";
import { systemLine, toolLine } from "../outlet/lines.ts";
import { outlet, outletLine } from "../outlet/outlet.ts";

export const HAND_TEXT_MAX = 1500;     // 発言・返事の 1 行の本文の上限（右腕の文脈を食わない）
export const HAND_TITLE_MAX = 100;
export const SECRET_WITHHELD = "（秘密の置き場を読んだかもしれないターンの本文は右腕に渡さない。全文はオーナーが CLI の san read で見る）";

export type HandLine = { seq: number; turn_id: string | null; kind: string; text: string; created_at: number };

// 秘密を読んだかもしれないターン（progress.ts の strictApproval と同じ見方 + digest の secret の読み出し。伏せる側に倒す）
export function secretTurns(ctx: Ctx, turnIds: readonly (string | null)[]): Set<string> {
  const ids = [...new Set(turnIds.filter((t): t is string => typeof t === "string"))];
  const out = new Set<string>();
  const q = ctx.db.prepare(
    `SELECT 1 FROM approvals WHERE turn_id = ? AND status = 'allowed'
       AND (CASE WHEN kinds IS NULL THEN rule IN ('secret', 'self', 'remote_destroy') ELSE EXISTS (SELECT 1 FROM json_each(approvals.kinds) WHERE value = 'secret') END)
     LIMIT 1`,
  );
  const dq = ctx.db.prepare("SELECT digest FROM turns WHERE id = ?");
  for (const id of ids) {
    if (q.get(id)) {
      out.add(id);
      continue;
    }
    const d = parseDigest((dq.get(id) as { digest: string | null } | undefined)?.digest ?? null);
    if (d && d.secret.length > 0) out.add(id);
  }
  return out;
}

const isSecretTurn = (ctx: Ctx, turnId: string | null): boolean => turnId !== null && secretTurns(ctx, [turnId]).has(turnId);

function bodyOf(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw) as unknown;
      return typeof v === "object" && v !== null ? v as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
}

// 1 行（body は台帳の JSON の文字列か、読み直したオブジェクト）
export function handLine(l: Omit<LineRow, "session_id" | "body"> & { body: unknown }, secret: boolean): HandLine {
  const b = bodyOf(l.body);
  const text = typeof b.text === "string" ? b.text : "";
  let out: string;
  if (l.kind === "tool") out = outlet(toolLine(b), { strict: secret, max: HAND_TEXT_MAX }).text;
  else if (l.kind === "system") out = outlet(systemLine(text), { strict: secret, max: HAND_TEXT_MAX }).text;
  else if (secret) out = SECRET_WITHHELD;
  else out = outlet(text, { max: HAND_TEXT_MAX }).text;
  return { seq: l.seq, turn_id: l.turn_id, kind: l.kind, text: out, created_at: l.created_at };
}

export function handLines(ctx: Ctx, rows: (Omit<LineRow, "session_id" | "body"> & { body: unknown })[]): HandLine[] {
  const secret = secretTurns(ctx, rows.map((r) => r.turn_id));
  return rows.map((r) => handLine(r, r.turn_id !== null && secret.has(r.turn_id)));
}

export function handTitle(title: string): string {
  return outletLine(title, HAND_TITLE_MAX).text;
}

// セッション。渡す欄を列挙する（server・caps・runtime・detail は渡さない）
export function handSession(ctx: Ctx, v: SessionView): Record<string, unknown> {
  const last = v.last_line;
  return {
    id: v.id,
    title: handTitle(v.title),
    project: { id: v.project.id, name: handTitle(v.project.name) },
    status: v.status, display: v.display, status_at: v.status_at,
    pending_approvals: v.pending_approvals,
    ...(v.retry_due_at !== undefined ? { retry_due_at: v.retry_due_at } : {}),
    last_line: last ? handLines(ctx, [last])[0] : null,
  };
}

// 承認は id・道具の名前・型の印だけ（入力・要約・質問の文は渡さない）
export function handApproval(a: ApprovalRow): Record<string, unknown> {
  return { id: a.id, kind: a.kind, session_id: a.session_id, turn_id: a.turn_id, tool: handTitle(a.tool), danger: a.danger === 1, status: a.status, expires_at: a.expires_at };
}

// ターン。秘密のターンは要約の文を渡さず、数（道具・失敗・ファイル・字数・secret の読み出し）だけ
export function handTurn(ctx: Ctx, t: TurnRow): Record<string, unknown> {
  const d = parseDigest(t.digest);
  const secret = isSecretTurn(ctx, t.id);
  const digest = d
    ? { text: secret ? SECRET_WITHHELD : outlet(d.text, { max: HAND_TEXT_MAX }).text, source: d.source, cut: d.cut, tools: d.tools, failed: d.failed, files: d.files, ms: d.ms, chars: d.chars, secret: d.secret.length }
    : null;
  return { id: t.id, status: t.status, attempt: t.attempt, retry_due_at: t.retry_due_at, error_kind: t.error_kind, digest, origin: t.origin, via: t.via };
}

// あなたの番の 1 行。承認・質問の知らせの本文は要約（命令の全文）なので決まった文に替える
// 秘密の知らせ（そのターンか、そのセッションの直近のターンが秘密のターン）は、本文と題の写しを SECRET_WITHHELD に替える
export function handNotice(ctx: Ctx, n: NoticeRow, session: { id: string; title: string; project: { id: string; name: string } } | null, a: ApprovalRow | undefined): Record<string, unknown> {
  const secret = isSecretTurn(ctx, n.turn_id) || (n.session_id !== null && isSecretTurn(ctx, lastTurn(ctx.db, n.session_id)?.id ?? null));
  const body = n.kind === "approval" || n.kind === "question"
    ? `${n.kind === "question" ? "質問" : "承認"}待ち（${a ? handTitle(a.tool) : "道具"}）。カードは #右腕 に出ている（右腕は答えられない）`
    : secret ? SECRET_WITHHELD : outlet(n.body, { strict: true, max: HAND_TEXT_MAX }).text;
  return {
    id: n.id, kind: n.kind,
    session: session ? { id: session.id, title: secret ? SECRET_WITHHELD : handTitle(session.title), project: { id: session.project.id, name: handTitle(session.project.name) } } : null,
    ...(a ? { approval: handApproval(a) } : {}),
    body, due_at: n.due_at, created_at: n.created_at,
  };
}
