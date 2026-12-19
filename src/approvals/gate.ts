// 承認の窓口（docs/design/m1-core.md §5.6・§2 の先勝ち・§3.2 の Gate）。
// 訊く物は approvals + notices の行にし、答え・拒否・時間切れ・取り消しで呼び戻しに返す。状態（turns）を移すのは core。
// 決める書き込みは「WHERE id=? AND status='pending'」の 1 文だけ（先勝ち）。メモリの待ちを解くのは、台帳の確定を見た後。
// 承認の結果の行（許可しました など）は core が書くので、ここでは足さない。
// Discord の口（via=discord）からの答えは、押した人・カードの投稿・input のハッシュを Server でも照合する（docs/design/discord.md §3.4）。
// 右腕（via=hand）からは決めさせない（§2。経路の段でも断る。ここは 2 枚目）。
import { createHash, timingSafeEqual } from "node:crypto";
import { audit, type Actor } from "../core/audit.ts";
import { createNotice, handleApprovalNotice } from "../core/notices.ts";
import { CoreError, type Ctx } from "../core/store.ts";
import { newId } from "../lib/id.ts";
import type { PeerOrigin } from "../os/peer.ts";
import type { Ask, Gate, Policy } from "../ports.ts";
import type { Answer, Question } from "../runtime/types.ts";
import { effectivePolicy } from "./policy.ts";
import { judge, type MustRule, type RuleEnv, type Verdict } from "./rules.ts";

export const EXPIRED_TEXT = "時間切れで拒否";
export const ENDED_TEXT = "ターンが終わった";
export const DENIED_TEXT = "オーナーが拒否";
// オートモードでカードに残す型（discord.md §3.2。危険の印は Verdict.danger で見る）。ほかの型は分類器に任せる。
// guard（後で自動で実行・適用される置き場への書き込み）はオーナーの決定（2026-12-19「カードにする」）で足した
export const CARD_KINDS: readonly MustRule[] = ["self", "remote_destroy", "secret", "guard"];

// カードに残す 5 種（危険の印・self・remote_destroy・secret・guard）のどれかに当たるか。
export function keepsCard(v: Verdict): boolean {
  return v.danger || v.kinds.some((k) => CARD_KINDS.includes(k));
}
const SUMMARY_MAX = 80;   // 知らせ（Webhook に出る）に載せる命令の先頭の字数

export type ApprovalStatus = "pending" | "allowed" | "denied" | "expired" | "cancelled";
export type ApprovalRow = {
  id: string; server_id: string; session_id: string; turn_id: string; request_id: string; kind: "permission" | "question";
  tool: string; input: string; summary: string; rule: string; danger: number; status: ApprovalStatus;
  answer: string | null; expires_at: number; decided_at: number | null; via: string | null; device_id: string | null; created_at: number;
  card_message_id: string | null; card_content_sha256: string | null;
};

// A18 の本文。answers は API の形（問いの文 → label の配列か 1 つの文字列）。
export type Decision = { behavior: "allow" | "deny"; confirm?: boolean; answers?: unknown; message?: string };
// 決める人。turn は要求元の SAN_TURN（基盤の子の印。自己申告）。鍵が在れば（空文字でも）断る（§5.5 の 5）。
// origin はソケットの相手の見分け（src/os/peer.ts）。turn・unknown なら断る。無い（TCP・調べない OS）なら印だけ。
// discord は via=discord の時の必須 3 項目（A18 の本文の actor_user_id・message_id・input_sha256）。
// 欠けた項目は undefined（gate が 403 にして audit に残す）。
export type DiscordProof = { actorUserId?: string | undefined; messageId?: string | undefined; inputSha256?: string | undefined };
// check は決める直前（照合・状態・confirm の後。同じトランザクションの中）の足しの検査（D8 の PIN。src/core/pin.ts）。
// 理由を返せば 403 でその code と文（検査の書き込み = 違えた数などは残る）。
export type Decider = Actor & { turn?: string | null; origin?: PeerOrigin; discord?: DiscordProof; check?: (row: ApprovalRow) => { code: string; message: string } | null };
// カードの登録（口がカードを出した直後）。message_id = 投稿の id、content_sha256 = 投稿の本文の SHA-256（16 進）。
export type Card = { messageId: string; contentSha256: string };

export type GateOptions = {
  ctx: Ctx;              // core と同じ物（トランザクションと確定後の emit を共有する）
  env: RuleEnv;          // 判定に要る置き場と待ち受け
  timeoutMin: number;    // 設定の approval_timeout_min（1〜20）
  discordOwner?: string; // 設定の discord.owner_user_id（空・無い = 未設定。via=discord の答えは全部断る）
};

type Waiter = { requestId: string; turnId: string; resolve: (a: Answer) => void; cancelTimer: () => void };

export function getApproval(ctx: Ctx, id: string): ApprovalRow | undefined {
  return ctx.db.prepare("SELECT * FROM approvals WHERE id = ? AND server_id = ?").get(id, ctx.serverId) as ApprovalRow | undefined;
}

// 決めさせなかった理由（403 の code → 文）。
const REFUSED = {
  marked_origin: "基盤の子（SAN_TURN の在る所・作業セッションの scope の中）からは承認できない",
  origin_unknown: "要求元を確かめられなかった（基盤の子でないと分からないので断った）",
  hand_forbidden: "右腕からは承認できない",
  discord_owner_unset: "設定に Discord のオーナーの id が無いので、Discord からは承認できない",
  discord_mismatch: "押した人・カードの投稿・中身のどれかが合わない",
} as const;

// 同じ長さの時だけ比べる（長さは漏れてよい）。
function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// 台帳の approvals.input（JSON の文字列のまま。正規化しない）の UTF-8 の SHA-256 の 16 進。A17 などの view に出し、口はそれを持ち回るだけ。
export function inputSha256(row: Pick<ApprovalRow, "input">): string {
  return createHash("sha256").update(row.input, "utf8").digest("hex");
}

// via=discord の照合で外れた項目（値は返さない）。空なら合っている。
function discordMismatch(row: ApprovalRow, proof: DiscordProof | undefined, owner: string): string[] {
  if (owner === "") return ["owner_unset"];
  if (!proof || proof.actorUserId === undefined || proof.messageId === undefined || proof.inputSha256 === undefined) return ["missing"];
  const out: string[] = [];
  if (!same(proof.actorUserId, owner)) out.push("actor");
  if (row.card_message_id === null) out.push("card_unregistered");
  else if (!same(proof.messageId, row.card_message_id)) out.push("message");
  if (!same(proof.inputSha256, inputSha256(row))) out.push("input");
  return out;
}

function clip(s: string): string {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > SUMMARY_MAX ? line.slice(0, SUMMARY_MAX - 1) + "…" : line;
}

// 知らせに出す前に伏せる: KEY=値 の値・URL のクエリ。
export function redact(s: string): string {
  return s
    .replace(/(https?:\/\/[^\s?#'"]*)\?[^\s'"#]*/g, "$1?…")
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g, "$1=…");
}

// カードと知らせの 1 行。道具の種類と、命令・先の先頭だけ（Write・Edit の中身や mcp の入力は載せない）。
function summaryOf(req: Ask): string {
  const input = req.input ?? {};
  if (req.kind === "question") {
    const qs = input.questions as Question[] | undefined;
    const q = Array.isArray(qs) ? qs[0]?.question : undefined;
    return clip(redact(typeof q === "string" && q ? q : "質問"));
  }
  if ((req.tool === "Bash" || req.tool === "Monitor") && typeof input.command === "string") return `${req.tool}: ${clip(redact(input.command))}`;
  const target = input.file_path ?? input.notebook_path ?? input.path ?? input.url;
  if (typeof target === "string") return `${req.tool}: ${clip(redact(target))}`;
  return req.tool;
}

// API の answers → Runtime の answers（複数選びは ", " で繋ぐ。§3.3）。形が違えば 422。
function toAnswers(raw: unknown): Record<string, string> {
  const bad = (): never => { throw new CoreError(422, "invalid_answers", "answers は 問いの文 → 文字列か文字列の配列"); };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) out[k] = v.join(", ");
    else bad();
  }
  if (Object.keys(out).length === 0) bad();
  return out;
}

export class ApprovalGate implements Gate {
  readonly #ctx: Ctx;
  readonly #env: RuleEnv;
  readonly #timeoutMs: number;
  readonly #discordOwner: string;
  readonly #waiting = new Map<string, Waiter>();   // approval id → 待ち（この起動で作った物）
  readonly #timers = new Map<string, () => void>(); // approval id → タイマーの取り消し
  #closed = false;

  constructor(opts: GateOptions) {
    if (!Number.isInteger(opts.timeoutMin) || opts.timeoutMin < 1 || opts.timeoutMin > 20) throw new Error("approval_timeout_min は 1〜20 の整数");
    this.#ctx = opts.ctx;
    this.#env = opts.env;
    this.#timeoutMs = opts.timeoutMin * 60_000;
    this.#discordOwner = opts.discordOwner ?? "";
  }

  // §5.1 の判定（ask と同じ物）。core が TurnSpec.judge に束ね、アダプタが PreToolUse の呼び戻しで使う（§5.5 の 8）。
  judge(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): "ask" | "pass" {
    return this.#verdict(cwd, policy, tool, input).ask ? "ask" : "pass";
  }

  // オートモードの PreToolUse で使う（discord.md §3.1）。カードに残す 5 種だけ true。core が TurnSpec.card に束ねる。
  card(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): boolean {
    return keepsCard(this.#verdict(cwd, policy, tool, input));
  }

  #verdict(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): Verdict {
    return judge({ cwd, policy: effectivePolicy(policy, this.#env), tool, input: input ?? {} }, this.#env);
  }

  // 通す物は行を作らずに allow。訊く物は approvals + notices の行を作り、答えを待つ。質問は必ず訊く。
  // オートモードで canUseTool に来た物（req.auto）は、判定が通すでも行を作る（discord.md §3.5。覚えや判定で黙って通さない）。
  // その時の rule は、判定が訊くなら判定の型、通すなら来た理由（分類器が止め続けた = classifier・分類器が見ていない・理由が見分けられない = auto_unchecked・ほか = auto）
  ask(req: Ask): { pending: boolean; answer: Promise<Answer> } {
    let verdict: { ask: boolean; rule: string; danger: boolean; kinds?: MustRule[] } = req.kind === "question"
      ? { ask: true, rule: "question", danger: false }
      : this.#verdict(req.cwd, req.policy, req.tool, req.input);
    if (req.auto && !verdict.ask) {
      verdict = { ...verdict, ask: true, rule: req.auto.reasonType === "classifier" && !req.auto.unchecked ? "classifier"
      : req.auto.unchecked || req.auto.reasonType === "" ? "auto_unchecked" : "auto" };
    }
    if (!verdict.ask) return { pending: false, answer: Promise.resolve({ requestId: req.requestId, behavior: "allow" }) };
    const ctx = this.#ctx;
    const now = ctx.clock.now();
    const id = newId("a", now);
    const expiresAt = now + this.#timeoutMs;
    const summary = summaryOf(req);
    ctx.tx(() => {
      ctx.db.prepare(
        `INSERT INTO approvals (id, server_id, session_id, turn_id, request_id, kind, tool, input, summary, rule, kinds, danger, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, ctx.serverId, req.sessionId, req.turnId, req.requestId, req.kind, req.tool, JSON.stringify(req.input ?? {}), summary,
        verdict.rule, verdict.kinds ? JSON.stringify(verdict.kinds) : null, verdict.danger ? 1 : 0, expiresAt, now);
      createNotice(ctx, { kind: req.kind === "question" ? "question" : "approval", dedupeKey: `approval:${id}`, body: summary,
        sessionId: req.sessionId, turnId: req.turnId, approvalId: id, dueAt: expiresAt });
      audit(ctx, { via: "system" }, "approval.ask", id, { session_id: req.sessionId, turn_id: req.turnId, tool: req.tool, rule: verdict.rule, danger: verdict.danger,
        ...(req.auto ? { auto: req.auto.unchecked ? "unchecked" : req.auto.reasonType || "unknown" } : {}) });
      ctx.emit({ type: "approval", approvalId: id });
    });
    const { promise, resolve } = Promise.withResolvers<Answer>();
    this.#waiting.set(id, { requestId: req.requestId, turnId: req.turnId, resolve, cancelTimer: this.#arm(id, expiresAt) });
    return { pending: true, answer: promise };
  }

  // §2「ターンが終わる時の決まり」。core のトランザクションの中で呼ばれる（中で BEGIN しない。ctx.tx はその一部として走る）。
  endTurn(turnId: string): void {
    const ctx = this.#ctx;
    ctx.tx(() => {
      const rows = ctx.db.prepare(
        "UPDATE approvals SET status = 'cancelled', decided_at = ?, via = 'system' WHERE turn_id = ? AND status = 'pending' AND server_id = ? RETURNING id",
      ).all(ctx.clock.now(), turnId, ctx.serverId) as { id: string }[];
      for (const r of rows) {
        handleApprovalNotice(ctx, r.id);
        audit(ctx, { via: "system" }, "approval.cancel", r.id, { turn_id: turnId });
        ctx.emit({ type: "approval", approvalId: r.id });
      }
    });
    for (const [id, w] of this.#waiting) {
      if (w.turnId === turnId) this.#settle(id, "cancelled", { requestId: w.requestId, behavior: "deny", message: ENDED_TEXT });
    }
  }

  // 承認を決める（A18・CLI の approve / deny / answer）。http が直に呼ぶ。勝てば決めた後の行を返す。
  // 404 無い ／ 403 印の在る所・基盤の子から（marked_origin）・要求元が分からない（origin_unknown）・右腕から（hand_forbidden）・
  // Discord の照合が外れた（discord_mismatch）・オーナーの id が未設定（discord_owner_unset）／ 409 already_decided（時間切れ・取り消しの後を含む）／ 409 confirm_required ／ 422 答えの形
  decide(approvalId: string, d: Decision, by: Decider): ApprovalRow {
    const ctx = this.#ctx;
    const out = ctx.tx(() => {
      const row = getApproval(ctx, approvalId);
      if (!row) throw new CoreError(404, "not_found", "承認が無い");
      if (by.turn !== undefined && by.turn !== null) {   // 鍵が在れば（空文字でも）印あり
        audit(ctx, by, "approval.refuse_marked", approvalId, { reason: "header", turn: by.turn });
        return { refused: "marked_origin" as const };
      }
      if (by.origin?.kind === "turn") {
        audit(ctx, by, "approval.refuse_marked", approvalId, { reason: "peer", unit: by.origin.unit });
        return { refused: "marked_origin" as const };
      }
      if (by.origin?.kind === "unknown") {
        audit(ctx, by, "approval.refuse_marked", approvalId, { reason: "unknown", detail: by.origin.reason });
        return { refused: "origin_unknown" as const };
      }
      if (by.via === "hand") {
        audit(ctx, by, "approval.refuse_hand", approvalId);
        return { refused: "hand_forbidden" as const };
      }
      if (by.via === "discord") {
        // 値（id・ハッシュ）は残さない。外れた項目の種類と、押した人の id の SHA-256 の頭 8 字（誰が押したかを後で追う）
        const reasons = discordMismatch(row, by.discord, this.#discordOwner);
        if (reasons.length > 0) {
          const actor = by.discord?.actorUserId;
          audit(ctx, { via: by.via }, "approval.refuse_discord", approvalId, {
            reasons, ...(actor === undefined ? {} : { actor: createHash("sha256").update(actor, "utf8").digest("hex").slice(0, 8) }),
          });
          return { refused: reasons[0] === "owner_unset" ? "discord_owner_unset" as const : "discord_mismatch" as const };
        }
      }
      if (d.behavior !== "allow" && d.behavior !== "deny") throw new CoreError(422, "invalid_behavior", "behavior は allow か deny");
      if (row.status !== "pending") throw new CoreError(409, "already_decided", "もう決まっている");
      if (d.behavior === "allow" && row.danger && d.confirm !== true) throw new CoreError(409, "confirm_required", "危険な操作は confirm:true が要る");
      const extra = by.check?.(row);
      if (extra) return { refused: extra };
      let answer: Answer;
      let stored: unknown;
      if (d.behavior === "deny") {
        const message = typeof d.message === "string" && d.message.trim() ? d.message.trim() : DENIED_TEXT;
        answer = { requestId: row.request_id, behavior: "deny", message };
        stored = { message };
      } else if (row.kind === "question") {
        if (d.answers === undefined) throw new CoreError(422, "answers_required", "質問には answers が要る");
        const answers = toAnswers(d.answers);
        answer = { requestId: row.request_id, behavior: "allow", answers };
        stored = { answers: d.answers };
      } else {
        answer = { requestId: row.request_id, behavior: "allow" };
        stored = null;
      }
      const status: ApprovalStatus = d.behavior === "allow" ? "allowed" : "denied";
      const r = ctx.db.prepare(
        "UPDATE approvals SET status = ?, answer = ?, decided_at = ?, via = ?, device_id = ? WHERE id = ? AND status = 'pending'",
      ).run(status, stored === null ? null : JSON.stringify(stored), ctx.clock.now(), by.via, by.deviceId ?? null, approvalId);
      if (r.changes === 0) throw new CoreError(409, "already_decided", "もう決まっている");
      handleApprovalNotice(ctx, approvalId);
      const action = d.behavior === "deny" ? "approval.deny" : row.kind === "question" ? "approval.answer" : "approval.allow";
      audit(ctx, by, action, approvalId, { session_id: row.session_id, tool: row.tool, rule: row.rule, danger: row.danger === 1 });
      ctx.emit({ type: "approval", approvalId });
      return { refused: false as const, status, answer };
    });
    if (out.refused !== false) throw typeof out.refused === "string" ? new CoreError(403, out.refused, REFUSED[out.refused]) : new CoreError(403, out.refused.code, out.refused.message);
    this.#settle(approvalId, out.status, out.answer);
    return getApproval(ctx, approvalId)!;
  }

  // カードを登録する（via=discord だけ。経路の段で断る）。先勝ち・1 承認に 1 つ。決まった後は 409。
  registerCard(approvalId: string, card: Card, by: Actor): void {
    const ctx = this.#ctx;
    ctx.tx(() => {
      const row = getApproval(ctx, approvalId);
      if (!row) throw new CoreError(404, "not_found", "承認が無い");
      if (row.status !== "pending") throw new CoreError(409, "already_decided", "もう決まっている");
      const r = ctx.db.prepare(
        "UPDATE approvals SET card_message_id = ?, card_content_sha256 = ? WHERE id = ? AND status = 'pending' AND card_message_id IS NULL",
      ).run(card.messageId, card.contentSha256, approvalId);
      if (r.changes === 0) throw new CoreError(409, "card_exists", "カードはもう登録されている");
      audit(ctx, by, "approval.card", approvalId);   // 投稿の id・本文は残さない
    });
  }

  // 起動時: 切れた pending を expired にし、まだ切れていない物にタイマーを掛け直す。expired にした数を返す。
  sweep(): number {
    const ctx = this.#ctx;
    const rows = ctx.db.prepare("SELECT id, expires_at FROM approvals WHERE server_id = ? AND status = 'pending'").all(ctx.serverId) as { id: string; expires_at: number }[];
    let n = 0;
    for (const r of rows) {
      if (r.expires_at <= ctx.clock.now()) {
        if (this.#expire(r.id)) n++;
      } else if (!this.#timers.has(r.id)) {
        this.#arm(r.id, r.expires_at);
      }
    }
    return n;
  }

  // 以後タイマーを掛けない・走らせない（終了の時・テスト）。
  close(): void {
    this.#closed = true;
    for (const cancel of this.#timers.values()) cancel();
    this.#timers.clear();
  }

  // 時間切れのタイマー（Server の側。§5.6）。
  #arm(id: string, at: number): () => void {
    const cancel = this.#ctx.clock.setTimeout(() => {
      this.#timers.delete(id);
      if (this.#closed) return;
      try {
        this.#expire(id);
      } catch (e) {
        console.error(`approvals: 時間切れを書けない: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, Math.max(0, at - this.#ctx.clock.now()));
    this.#timers.set(id, cancel);
    return cancel;
  }

  // 勝てば true。notices の行は残し（鳴らし直さない）、due_at を NULL にする。
  #expire(id: string): boolean {
    const ctx = this.#ctx;
    const won = ctx.tx(() => {
      const r = ctx.db.prepare("UPDATE approvals SET status = 'expired', decided_at = ?, via = 'timer' WHERE id = ? AND status = 'pending' AND server_id = ?")
        .run(ctx.clock.now(), id, ctx.serverId);
      if (r.changes === 0) return false;
      ctx.db.prepare("UPDATE notices SET due_at = NULL WHERE approval_id = ?").run(id);
      audit(ctx, { via: "timer" }, "approval.expire", id);
      ctx.emit({ type: "approval", approvalId: id });
      return true;
    });
    const w = this.#waiting.get(id);
    if (won && w) this.#settle(id, "expired", { requestId: w.requestId, behavior: "deny", message: EXPIRED_TEXT });
    return won;
  }

  // メモリの待ちを解く。台帳の確定を見てから（トランザクションの中なら抜けるのを待つ）。行がその状態で確定していなければ解かない。
  #settle(id: string, status: ApprovalStatus, answer: Answer): void {
    const check = (): void => {
      if (!this.#ctx.db.isOpen) return;
      if (this.#ctx.db.isTransaction) { setImmediate(check); return; }
      const w = this.#waiting.get(id);
      if (!w) return;
      const row = this.#ctx.db.prepare("SELECT status FROM approvals WHERE id = ?").get(id) as { status: string } | undefined;
      if (row?.status !== status) return;   // 巻き戻った
      this.#waiting.delete(id);
      w.cancelTimer();
      this.#timers.delete(id);
      w.resolve(answer);
    };
    queueMicrotask(check);
  }
}
