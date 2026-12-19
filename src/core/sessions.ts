// セッションの芯（docs/design/m1-core.md §2・§3.2 TurnControl）。プロジェクトの登録・セッションの作成・発言・停止・［続ける］・
// ターンを走らせて Event を台帳に写す・一覧の display。基盤・scope・承認・枠は引数で受け、実装を import しない（§9）。
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { newId } from "../lib/id.ts";
import { isUnderClaudeDir } from "../paths.ts";
import type { Ask, Gate, Policy, QuotaPolicy, Scopes, TurnControl } from "../ports.ts";
import type { Answer, Effort, ErrorKind, Event, McpDegraded, Runtime, RuntimeId, TurnSpec } from "../runtime/types.ts";
import { outlet } from "../outlet/outlet.ts";
import { audit, type Actor } from "./audit.ts";
import { makeDigest } from "./digest.ts";
import { cacheCheck, type CacheCheck } from "./fingerprint.ts";
import { handleTurnNotices, openNotices } from "./notices.ts";
import { Queue } from "./queue.ts";
import { recover, unitPrefix } from "./recover.ts";
import { applyTurn } from "./state.ts";
import {
  appendLine, CoreError, getProject, getSession, getTurn, lastTurn,
  type Ctx, type LineRow, type ProjectRow, type SessionRow, type SessionStatus, type TurnRow,
} from "./store.ts";

export const CONTINUE_TEXT = "中断した所から続けてください";
export const RETRY_TEXT = "利用枠が解けました。止まった所から続けてください";
const STOPPED_TEXT = "止めました";
const RESUMABLE = ["interrupted", "failed", "stopped"];
const STOPPABLE = ["queued", "running", "waiting_approval", "quota_wait"];
const NOTE_MAX = 200;
// MCP の設定の notice の行（#50）。理由の種類と数だけ。パス・名前・値・URL は書かない
const MCP_WHY: Record<McpDegraded, string> = {
  "too-big": "大きすぎる", "not-json": "JSON でない", "not-file": "通常ファイルでない", unreadable: "読めない",
  "bad-name": "名前が決まりに合わない", "bad-shape": "型・形が違う", "too-many": "数の上限を超える",
};
const MCP_DROPPED: McpDegraded[] = ["bad-name", "bad-shape", "too-many"];

export function mcpLine(ev: Extract<Event, { type: "notice"; kind: "mcp_degraded" }>): string {
  return MCP_DROPPED.includes(ev.reason)
    ? `MCP の ${ev.count} 個を渡さなかった（理由: ${MCP_WHY[ev.reason]}）`
    : `MCP の設定を読めなかったので、MCP 無しで起こした（理由: ${MCP_WHY[ev.reason]}）`;
}

// オートモードの層の notice の行（#85）。数と道具の名前だけ。規則の文・値は書かない
export function autoSettingsLine(ev: Extract<Event, { type: "notice"; kind: "auto_settings" }>): string {
  switch (ev.reason) {
    case "auto-soft-deny": return `オートモードの soft_deny に規則が ${ev.count} 件在る（既定の規則は残した）`;
    case "additional-directories": return `作業フォルダの外の許し（permissions.additionalDirectories）が ${ev.count} 件在る。オートモードでは、その中の操作が分類器を通らずに走りうる`;
    case "auto-environment": return `プロジェクト側の設定にオートモードの environment が ${ev.count} 件在る（分類器の信頼先を広げうる）`;
    case "permissions-allow": {
      const names = [...ev.tools, ...(ev.other > 0 ? [`ほか ${ev.other} 件`] : [])].join("・");
      return `許可の一覧（permissions.allow）に Bash・PowerShell 以外が ${ev.count} 件在る（道具: ${names || "不明"}）。オートモードでは分類器を飛ばしうる`;
    }
  }
}
const noticeKey = (ev: Extract<Event, { type: "notice" }>): string => `${ev.kind}:${ev.reason}`;

export type Display = "your_turn" | "running" | "quota_wait" | "failed" | "idle" | "offline";
export type SessionView = {
  id: string; title: string;
  project: { id: string; name: string }; runtime: string; server: { id: string; name: string };
  status: SessionStatus; display: Display; detail: string | null; status_at: number;
  last_line: (Omit<LineRow, "session_id" | "body"> & { body: unknown }) | null; pending_approvals: number; retry_due_at?: number;
  caps: Runtime["caps"] | null;
};

// 行の本文は台帳では JSON の文字列。応答では A12・SSE の line と同じくオブジェクトにする（§4.2）。
function lineBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// ---- プロジェクトの登録（A7。policy の検査は approvals/policy.ts で、http が先に呼ぶ）----

export type Places = { home: string; dataDir: string; configDir: string };   // 断る場所（$HOME そのもの・~/.claude・Server の置き場）

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function realOr(p: string): string {
  return existsSync(p) ? realpathSync(p) : p;
}

export function addProject(ctx: Ctx, input: { name: string; path: string; policy?: Policy; runtime?: RuntimeId }, places: Places, actor: Actor): ProjectRow {
  const bad = (why: string): never => { throw new CoreError(422, "invalid_project", why); };
  if (input.name.trim() === "") bad("名前が空");
  if (!isAbsolute(input.path)) bad("絶対パスでない");
  if (!existsSync(input.path) || !statSync(input.path).isDirectory()) bad("フォルダが無い");
  const path = realpathSync(input.path);
  if (path === "/") bad("/ は登録できない");
  if (path === realOr(places.home)) bad("$HOME そのものは登録できない");
  if (isUnderClaudeDir(path, places.home)) bad("~/.claude の下は登録できない");
  if (inside(path, realOr(places.dataDir)) || inside(path, realOr(places.configDir))) bad("Server の置き場の下は登録できない");
  const now = ctx.clock.now();
  const id = newId("p", now);
  return ctx.tx(() => {
    const dup = ctx.db.prepare("SELECT 1 FROM projects WHERE server_id = ? AND (name = ? OR path = ?)").get(ctx.serverId, input.name, path);
    if (dup) throw new CoreError(409, "project_exists", "同じ名前か同じパスのプロジェクトが在る");
    ctx.db.prepare("INSERT INTO projects (id, server_id, name, path, runtime, policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, ctx.serverId, input.name, path, input.runtime ?? "claude", JSON.stringify(input.policy ?? {}), now);
    audit(ctx, actor, "project.add", id, { name: input.name });
    return getProject(ctx.db, id)!;
  });
}

// ---- 発言の頭（§3.3）----

// [2026-12-15 16:40 +09:00 出どころ=owner 入口=web]。timezone が null なら機械の時刻帯。
export function promptHead(at: number, timezone: string | null, origin: string, via: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: timezone ?? undefined, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const tz = String(parts.timeZoneName);
  const offset = tz === "GMT" ? "+00:00" : tz.slice(3);
  return `[${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${offset} 出どころ=${origin} 入口=${via}]`;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function clip(s: string): string {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > NOTE_MAX ? line.slice(0, NOTE_MAX - 1) + "…" : line;
}

// ---- 芯 ----

export type SessionsDeps = {
  ctx: Ctx;                           // main.ts が 1 つ作り、#20〜#22 にも同じ物を配る（トランザクションと確定後の emit を共有する）
  bootId: string;                     // main.ts が起動ごとに作る（turns.owner_boot）
  runtimes: Runtime[]; scopes: Scopes; gate: Gate; quota: QuotaPolicy;
  timezone: string | null;            // 設定の timezone
};

export class Sessions implements TurnControl {
  readonly ctx: Ctx;
  readonly #d: SessionsDeps;
  readonly #runtimes: Map<string, Runtime>;
  readonly #queue: Queue;
  readonly #active = new Map<string, string>();   // 走らせているターン → プロジェクト。scope を止め終えるまで（台帳が終わっていても）同じ cwd を塞ぐ
  // MCP・オートモードの層の notice（#50・#85）。行は、セッションの前のターンに無かった理由の時だけ。
  // 知らせ（MCP は BusEvent、オートモードの層は journal だけ）は、この起動中に初めての理由の時だけ。理由は「kind:reason」
  readonly #mcpLast = new Map<string, Set<string>>();   // セッション → 設定を読んだ最後のターンの理由
  readonly #mcpNotified = new Set<string>();
  #closed = false;

  constructor(deps: SessionsDeps) {
    this.#d = deps;
    this.ctx = deps.ctx;
    this.#runtimes = new Map(deps.runtimes.map((r) => [r.id as string, r]));
    this.#queue = new Queue(this.ctx, deps.quota, {
      start: (t, rt) => this.#begin(t, rt),
      busy: () => this.#active.values(),
      fail: (t, e) => this.#fail(t.id, "crashed", errText(e), null),
    });
  }

  // 起動時: 持ち主のいないターンを中断に倒し、scope を掃いてから順番待ちを回す。
  async start(): Promise<string[]> {
    const interrupted = await recover(this.ctx, this.#d.gate, this.#d.scopes, this.#d.bootId);
    this.pump();
    return interrupted;
  }

  // 以後は台帳に書かない（テストで「core を捨てる」のと、終了の時）。
  close(): void {
    this.#closed = true;
    this.#queue.close();
  }

  // A10。text が在れば最初のターンも作る。
  createSession(input: { projectId: string; title?: string; model?: string | null; effort?: Effort | null; text?: string }, actor: Actor): { session: SessionView; turn: TurnRow | null } {
    const project = getProject(this.ctx.db, input.projectId);
    if (!project || project.server_id !== this.ctx.serverId) throw new CoreError(404, "not_found", "プロジェクトが無い");
    if (!this.#runtimes.has(project.runtime)) throw new CoreError(422, "runtime_unavailable", `基盤 ${project.runtime} が無い`);
    const text = input.text?.trim() ? input.text : undefined;
    const title = input.title?.trim() || (text ? clip(text.split("\n")[0]!).slice(0, 40) : project.name);
    const now = this.ctx.clock.now();
    const id = newId("s", now);
    const turnId = this.ctx.tx(() => {
      this.ctx.db.prepare(
        "INSERT INTO sessions (id, server_id, project_id, runtime, title, model, effort, status, status_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)",
      ).run(id, this.ctx.serverId, project.id, project.runtime, title, input.model ?? null, input.effort ?? null, now, now);
      audit(this.ctx, actor, "session.create", id);
      this.ctx.emit({ type: "session", sessionId: id });
      return text === undefined ? null : this.#newTurn(id, text, actor);
    });
    this.pump();
    return { session: this.view(id), turn: turnId ? getTurn(this.ctx.db, turnId)! : null };
  }

  // A13。生きたターンが在れば 409。quota_wait なら受けて、待ちを取り消す。
  send(sessionId: string, text: string, actor: Actor): TurnRow {
    if (text.trim() === "") throw new CoreError(422, "empty_text", "発言が空");
    const turnId = this.ctx.tx(() => {
      const last = this.#lastOf(sessionId);
      if (last && ["queued", "running", "waiting_approval"].includes(last.status)) throw new CoreError(409, "turn_active", "動いているターンが在る");
      if (last?.status === "quota_wait") applyTurn(this.ctx, this.#d.gate, { to: "stopped", turnId: last.id, line: STOPPED_TEXT });
      audit(this.ctx, actor, "session.send", sessionId);
      return this.#newTurn(sessionId, text, actor);
    });
    this.pump();
    return getTurn(this.ctx.db, turnId)!;
  }

  // A15。最後のターンが interrupted・failed・stopped のときだけ。会話が在れば resume して決まった文、無ければ元の prompt を送り直す。
  continue(sessionId: string, actor: Actor): TurnRow {
    const turnId = this.ctx.tx(() => {
      const session = this.#session(sessionId);
      const last = lastTurn(this.ctx.db, sessionId);
      if (!last || !RESUMABLE.includes(last.status)) throw new CoreError(409, "not_resumable", "続けられる状態でない");
      audit(this.ctx, actor, "session.continue", sessionId, { from: last.id });
      return this.#newTurn(sessionId, session.conversation_id ? CONTINUE_TEXT : last.prompt, actor);
    });
    this.pump();
    return getTurn(this.ctx.db, turnId)!;
  }

  // A14。queued・running・waiting_approval・quota_wait に効く。動いていれば基盤を止める（止まった後に解決する）。
  async stopSession(sessionId: string, actor: Actor): Promise<SessionView> {
    const last = this.#lastOf(sessionId);
    if (!last || !STOPPABLE.includes(last.status)) throw new CoreError(409, "not_active", "止める物が無い");
    await this.#stopTurn(last.id, actor);
    return this.view(sessionId);
  }

  // A16 ［やり直さない］。quota_wait 以外は 409。
  cancelRetry(sessionId: string, actor: Actor): SessionView {
    const last = this.#lastOf(sessionId);
    if (last?.status !== "quota_wait") throw new CoreError(409, "not_quota_wait", "利用枠待ちでない");
    this.#stopTurn(last.id, actor).catch(() => {});   // quota_wait は基盤を止めないので、ここで投げる物は無い見込み
    return this.view(sessionId);
  }

  // ---- TurnControl（#21 が呼ぶ）----

  // quota_wait → retried と、同じ会話を resume する新しいターン（origin=retry・attempt+1）。
  retry(turnId: string): void {
    const done = this.ctx.tx(() => {
      const old = getTurn(this.ctx.db, turnId);
      if (!old || !applyTurn(this.ctx, this.#d.gate, { to: "retried", turnId })) return false;
      applyTurn(this.ctx, this.#d.gate, {
        to: "queued", turn: { sessionId: old.session_id, origin: "retry", via: old.via, prompt: RETRY_TEXT, retryOf: old.id, attempt: old.attempt + 1 },
      });
      return true;
    });
    if (done) this.pump();
  }

  stop(turnId: string, via: string): void {
    this.#stopTurn(turnId, { via }).catch(() => {});   // 基盤の cancel が断っても、ターンは既に stopped で、scope は #run の終わりで止める
  }

  pump(): void {
    if (!this.#closed) this.#queue.pump();
  }

  // ---- 読む ----

  cacheCheck(): CacheCheck {
    return cacheCheck(this.ctx, [...this.#runtimes.values()]);
  }

  // A9。あなたの番が先頭、ほかは状態の変わった新しい順。
  list(filter: { project?: string; display?: Display } = {}): SessionView[] {
    const ids = (this.ctx.db.prepare("SELECT id FROM sessions WHERE server_id = ? AND (? IS NULL OR project_id = ?)")
      .all(this.ctx.serverId, filter.project ?? null, filter.project ?? null) as { id: string }[]).map((r) => r.id);
    return ids.map((id) => this.view(id))
      .filter((v) => !filter.display || v.display === filter.display)
      .sort((a, b) => Number(b.display === "your_turn") - Number(a.display === "your_turn") || b.status_at - a.status_at);
  }

  view(sessionId: string): SessionView {
    const db = this.ctx.db;
    const s = this.#session(sessionId);
    const project = getProject(db, s.project_id)!;
    const server = db.prepare("SELECT id, name FROM servers WHERE id = ?").get(s.server_id) as { id: string; name: string };
    const last = db.prepare("SELECT seq, turn_id, kind, body, created_at FROM lines WHERE session_id = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId) as Omit<LineRow, "session_id"> | undefined;
    const pending = (db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE session_id = ? AND status = 'pending'").get(sessionId) as { n: number }).n;
    const turn = lastTurn(db, sessionId);
    const { display, detail } = this.#display(s, turn);
    const v: SessionView = {
      id: s.id, title: s.title, project: { id: project.id, name: project.name }, runtime: s.runtime, server,
      status: s.status, display, detail, status_at: s.status_at, last_line: last ? { ...last, body: lineBody(last.body) } : null, pending_approvals: pending,
      caps: this.#runtimes.get(s.runtime)?.caps ?? null,
    };
    if (s.status === "quota_wait" && turn?.retry_due_at != null) v.retry_due_at = turn.retry_due_at;
    return v;
  }

  // §2 画面の状態。上から順に当てる。your_turn の detail は承認・質問・時間切れ → 失敗 → 中断 → 完了の順に 1 つ。
  #display(s: SessionRow, turn: TurnRow | undefined): { display: Display; detail: string | null } {
    const open: string[] = openNotices(this.ctx, s.id).map((n) => (n.approval_status === "expired" ? "expired" : n.kind));
    if (open.length > 0) {
      const order = ["approval", "question", "expired", "failed", "interrupted", "done", "signin_expiry"];
      return { display: "your_turn", detail: order.find((k) => open.includes(k)) ?? open[0]! };
    }
    switch (s.status) {
      case "running": case "waiting_approval": return { display: "running", detail: "running" };   // waiting_approval は承認の知らせが無い時だけここに来る
      case "queued": return { display: "running", detail: "queued" };
      case "quota_wait": return { display: "quota_wait", detail: turn?.retry_due_at != null ? "retry_due_at" : null };
      case "failed": case "interrupted": return { display: "failed", detail: s.status };
      default: return { display: "idle", detail: null };
    }
  }

  // ---- 中 ----

  #session(id: string): SessionRow {
    const s = getSession(this.ctx.db, id);
    if (!s || s.server_id !== this.ctx.serverId) throw new CoreError(404, "not_found", "セッションが無い");
    return s;
  }

  #lastOf(sessionId: string): TurnRow | undefined {
    this.#session(sessionId);
    return lastTurn(this.ctx.db, sessionId);
  }

  // 発言・［続ける］の新しいターン。前の done・failed・interrupted の知らせを片付ける。
  #newTurn(sessionId: string, prompt: string, actor: Actor): string {
    handleTurnNotices(this.ctx, sessionId);
    const id = applyTurn(this.ctx, this.#d.gate, { to: "queued", turn: { sessionId, origin: "owner", via: actor.via, prompt } });
    return id as string;
  }

  async #stopTurn(turnId: string, actor: Actor): Promise<boolean> {
    const before = getTurn(this.ctx.db, turnId);
    if (!before) return false;
    const ok = this.ctx.tx(() => {
      if (!applyTurn(this.ctx, this.#d.gate, { to: "stopped", turnId, line: STOPPED_TEXT })) return false;
      audit(this.ctx, actor, "turn.stop", turnId);
      return true;
    });
    if (!ok) return false;
    if (before.status === "running" || before.status === "waiting_approval") {
      const session = getSession(this.ctx.db, before.session_id)!;
      await this.#runtimes.get(session.runtime)?.cancel(turnId);
    } else {
      this.pump();
    }
    return true;
  }

  // queued → running（順番待ちから呼ばれる）。指紋を記録し、走らせ始める。
  #begin(turn: TurnRow, runtimeId: string): boolean {
    const rt = this.#runtimes.get(runtimeId);
    if (!rt || this.#closed) return false;
    const session = getSession(this.ctx.db, turn.session_id)!;
    const unit = `${unitPrefix(this.ctx.serverId)}${turn.id}.scope`;
    const ok = this.ctx.tx(() => {
      if (!applyTurn(this.ctx, this.#d.gate, { to: "running", turnId: turn.id, set: { owner_boot: this.#d.bootId, unit } })) return false;
      const hash = rt.fingerprint({ model: session.model, effort: session.effort as Effort | null });
      this.ctx.db.prepare("UPDATE sessions SET prompt_hash = ? WHERE id = ?").run(hash, session.id);
      return true;
    });
    if (ok) {
      this.#active.set(turn.id, session.project_id);
      this.#run(turn.id, rt, unit).catch(() => {});   // #run は中で受け止める。ここは念のため
    }
    return ok;
  }

  #live(turnId: string): boolean {
    const s = getTurn(this.ctx.db, turnId)?.status;
    return s === "running" || s === "waiting_approval";
  }

  // running / waiting_approval（順番待ちから始められなかった物は queued）→ failed。
  #fail(turnId: string, kind: ErrorKind, message: string, raw: unknown): void {
    applyTurn(this.ctx, this.#d.gate, {
      to: "failed", turnId, set: { error_kind: kind, error_raw: JSON.stringify(raw ?? { message }) },
      line: `失敗（${kind}）: ${message}`, notice: clip(`失敗（${kind}）: ${message}`),
    });
  }

  // 1 ターンを走らせ、Event を台帳に写す。終わり方に関わらず scope を止め、順番待ちを回す。
  async #run(turnId: string, rt: Runtime, unit: string): Promise<void> {
    try {
      await this.#play(turnId, rt);
    } finally {
      if (!this.#closed) {
        await this.#d.scopes.stop(unit).catch(() => {});   // 止められなくても先へ進む（次の起動で recover が掃く）
        this.#active.delete(turnId);
        try {
          this.pump();
        } catch (e) {
          console.error(`core: 順番待ちを回せない: ${errText(e)}`);
        }
      } else {
        this.#active.delete(turnId);
      }
    }
  }

  // 基盤を走らせ、Event を台帳に写す。投げずに終わる（失敗はターンの failed にする）。
  async #play(turnId: string, rt: Runtime): Promise<void> {
    let spec: TurnSpec;
    let session: SessionRow;
    let project: ProjectRow;
    let policy: Policy;
    try {
      const turn = getTurn(this.ctx.db, turnId)!;
      session = getSession(this.ctx.db, turn.session_id)!;
      project = getProject(this.ctx.db, session.project_id)!;
      policy = JSON.parse(project.policy) as Policy;
      spec = {
        turnId, sessionId: session.id, cwd: project.path, model: session.model, effort: session.effort as Effort | null,
        conversationId: session.conversation_id,
        // 右腕（via=hand）の送りの出どころは 右腕（discord.md §2。オーナーの言葉は本文の原文の囲いだけ）
        prompt: `${promptHead(turn.created_at, this.#d.timezone, turn.via === "hand" && turn.origin === "owner" ? "右腕" : turn.origin, turn.via)}\n${turn.prompt}`,
        env: { SAN_TURN: turnId }, unit: turn.unit!,
        judge: (tool, input) => this.#d.gate.judge(project.path, policy, tool, input),
        ...(this.#d.gate.card ? { card: (tool: string, input: Record<string, unknown>) => this.#d.gate.card!(project.path, policy, tool, input) } : {}),
      };
    } catch (e) {
      this.#failSafe(turnId, e);
      return;
    }
    const waiting = new Set<string>();   // 答えを待っている requestId
    const ask = (req: Omit<Ask, "turnId" | "sessionId" | "cwd" | "policy">): void => {
      const { pending, answer } = this.#d.gate.ask({ ...req, turnId, sessionId: session.id, cwd: project.path, policy });
      if (pending) {
        waiting.add(req.requestId);
        applyTurn(this.ctx, this.#d.gate, { to: "waiting_approval", turnId });
      }
      answer.then((a: Answer) => {
        if (this.#closed) return;
        rt.answer(turnId, a);
        if (!pending) return;
        waiting.delete(req.requestId);
        if (this.#live(turnId)) {
          const text = a.behavior === "deny" ? `拒否しました: ${a.message}` : req.kind === "question" ? "答えました" : "許可しました";
          appendLine(this.ctx, session.id, turnId, "system", { text });
          if (waiting.size === 0) applyTurn(this.ctx, this.#d.gate, { to: "running", turnId });
        }
      }).catch((e: unknown) => {
        // 答えを基盤に返せない・台帳に書けない: そのターンを失敗にして基盤を止める（scope は #run の終わりで止める）
        if (this.#closed) return;
        this.#failSafe(turnId, e);
        rt.cancel(turnId).catch(() => {});
      });
    };
    let ended = false;
    let lastText = "";
    const mcpPrev = this.#mcpLast.get(session.id) ?? new Set<string>();
    const mcpNow = new Set<string>();
    const onEvent = (ev: Event): void => {
      if (ev.type === "result" || ev.type === "error") ended = true;
      if (!this.#live(turnId)) return;   // 止めた・終わった後に来た物は写さない（止めると終わりの競合は先に書いた方が勝つ）
      switch (ev.type) {
        case "started":
          // 起きた = MCP を読み終えた。理由が無ければ直ったとみなし、覚えを消す（溜めない）
          if (mcpNow.size > 0) this.#mcpLast.set(session.id, mcpNow);
          else this.#mcpLast.delete(session.id);
          this.ctx.tx(() => {
            this.ctx.db.prepare("UPDATE sessions SET conversation_id = ? WHERE id = ?").run(ev.conversationId, session.id);
            this.ctx.emit({ type: "session", sessionId: session.id });
          });
          break;
        case "text":
          lastText = ev.text;
          appendLine(this.ctx, session.id, turnId, "assistant", { text: ev.text });
          break;
        case "tool":
          appendLine(this.ctx, session.id, turnId, "tool", { call_id: ev.callId, name: ev.name, summary: ev.summary, ok: ev.ok });
          break;
        case "permission_request":
          // オートモードで分類器が止め続けた・見ていない物は、その理由を会話の行に残してからカードにする（discord.md §3.5）
          // 理由の文は命令を含みうるので、出口の伏せ（src/outlet）を通す
          if (ev.auto?.unchecked) appendLine(this.ctx, session.id, turnId, "system", { text: "分類器が見ていないので訊きます" });
          else if (ev.auto?.reasonType === "classifier") appendLine(this.ctx, session.id, turnId, "system", { text: clip(outlet(`分類器が止め続けたので訊きます（理由: ${ev.auto.reason}）`).text) });
          else if (ev.auto?.reasonType === "") appendLine(this.ctx, session.id, turnId, "system", { text: "訊かれた理由が分からないので訊きます" });
          ask({ requestId: ev.requestId, kind: "permission", tool: ev.tool, input: ev.input, ...(ev.title === undefined ? {} : { title: ev.title }), ...(ev.auto ? { auto: ev.auto } : {}) });
          break;
        case "auto_denied":
          // 分類器などが人を通さずに断った（discord.md §3.1）。会話の行と audit に残す。audit には命令・理由の文を入れない
          this.ctx.tx(() => {
            // 命令の頭と理由の文は、出口の伏せ（src/outlet。秘密らしい文字列）を通してから行にする
            appendLine(this.ctx, session.id, turnId, "system", { text: clip(outlet(`分類器が止めた: ${ev.tool}${ev.summary ? `: ${ev.summary}` : ""}${ev.reason ? `（理由: ${ev.reason}）` : ""}`).text) });
            audit(this.ctx, { via: "system" }, "turn.auto_denied", turnId, { tool: ev.tool, reason_type: ev.reasonType });
          });
          break;
        case "question":
          ask({ requestId: ev.requestId, kind: "question", tool: "AskUserQuestion", input: { questions: ev.questions } });
          break;
        case "quota":
          this.#d.quota.seen(rt.id, ev);
          break;
        case "notice": {
          const key = noticeKey(ev);
          mcpNow.add(key);
          this.#mcpLast.set(session.id, mcpNow);
          if (!mcpPrev.has(key)) appendLine(this.ctx, session.id, turnId, "system", { text: ev.kind === "mcp_degraded" ? mcpLine(ev) : autoSettingsLine(ev) });
          if (!this.#mcpNotified.has(key)) {
            this.#mcpNotified.add(key);
            if (ev.kind === "mcp_degraded") {
              console.error(`core: MCP の設定の知らせ（理由: ${ev.reason}・セッション ${session.id}）`);   // journal に残す。値は出さない
              this.ctx.emit({ type: "mcp_degraded", reason: ev.reason, sessionId: session.id, turnId });
            } else console.error(`core: オートモードの層の知らせ（理由: ${ev.reason}・${ev.count} 件・セッション ${session.id}）`);
          }
          break;
        }
        case "result": {
          // 要約は result で終わった時だけ作る（質問・承認・誤りは要約しない。discord.md §5）
          const digest = makeDigest(this.ctx, turnId, lastText, getTurn(this.ctx.db, turnId)!.started_at);
          applyTurn(this.ctx, this.#d.gate, { to: "done", turnId, set: { usage: JSON.stringify(ev.usage), digest: JSON.stringify(digest) }, notice: lastText ? clip(lastText) : "完了" });
          break;
        }
        case "error":
          if (ev.kind === "stopped") {
            applyTurn(this.ctx, this.#d.gate, { to: "stopped", turnId, line: STOPPED_TEXT });
          } else if (ev.kind === "quota") {
            const t = getTurn(this.ctx.db, turnId)!;
            const r = this.#d.quota.onQuotaError({ id: turnId, attempt: t.attempt }, rt.id, ev.resetsAt ?? null);
            if (r === "fail") this.#fail(turnId, "quota", ev.message, ev.raw);
            else applyTurn(this.ctx, this.#d.gate, { to: "quota_wait", turnId, set: { retry_due_at: r.retryDueAt, error_kind: "quota", error_raw: JSON.stringify(ev.raw ?? null) }, line: "利用枠の上限。解けたらやり直します" });
          } else {
            // オートモードで止めた訳（起きたモードが違う・断り続けたカードの上限）は audit にも残す（discord.md §3.5）
            if (ev.cause) audit(this.ctx, { via: "system" }, "turn.auto_stop", turnId, { cause: ev.cause });
            this.#fail(turnId, ev.kind, ev.message, ev.raw);
          }
          break;
      }
    };
    try {
      for await (const ev of rt.run(spec)) {
        if (this.#closed) return;
        if (!ended) onEvent(ev);
      }
      if (!this.#closed && !ended && this.#live(turnId)) this.#fail(turnId, "crashed", "終わりの Event 無しで終わった", null);
    } catch (e) {
      if (!this.#closed) this.#failSafe(turnId, e);
    }
  }

  // 生きていれば crashed で失敗にする。台帳に書けなくても投げない。
  #failSafe(turnId: string, e: unknown): void {
    try {
      if (this.#live(turnId)) this.#fail(turnId, "crashed", errText(e), null);
    } catch (e2) {
      console.error(`core: ターンを失敗にできない: ${errText(e2)}`);
    }
  }
}
