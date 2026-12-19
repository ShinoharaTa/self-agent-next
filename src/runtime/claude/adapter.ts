// Claude のアダプタ（docs/design/m1-core.md §3.3・§5.5）。Agent SDK の query を 1 ターンずつ起こし、流れを Event に直す。
// - 子は scope（os/scope.ts）の中で起こし、ターンがどう終わっても scope を 1 回止める（G1）
// - 子の環境から API キーなどを落とし、SAN_TURN を足す（R4。env.ts）
// - 設定ファイルの env は flag 層の settings.env で戻し、プロジェクトの helper が在れば起こさない（§5.5 の 6。settings-guard.ts）
//   プロジェクトの enabledPlugins は flag 層の settings.enabledPlugins で user の値に戻し、plugin の取得元・設定の鍵が在れば起こさない（同じ）
// - skill・slash command の本文の !`cmd` は窓口（PreToolUse・canUseTool）を通らずに走るので、常に止める（§5.5 の 7。外す口なし。m0-results.md「#50」）
// - MCP は常に strictMcpConfig: true で、渡すのは user 範囲の物だけ（§5.7。mcp-user.ts。プロジェクトの .mcp.json などは起きない）
// - PreToolUse に来た呼び出しは道具の種類を問わず全部 san の判定（TurnSpec.judge）に掛け、ask の物は ask に倒して canUseTool で
//   permission_request にする（user・プロジェクトの設定の allow や skill の allowed-tools に当たる物でも。§5.5 の 8。m0-results.md「#18 の最初の確認」「#50 の 2」）。
//   pass の物は何も返さない（Claude 側の deny を allow で上書きしない）。canUseTool に来たら、その判定の結果で allow する（判定し直さない）
// - 承認の形は設定の claude.permission_mode（docs/design/discord.md §3.5）。"cards" は上のとおり（permissionMode:"default"）。
//   "auto" は Claude のオートモード（permissionMode:"auto"）: PreToolUse はカードに残す 5 種（TurnSpec.card）と質問だけ ask、ほかは何も返さず分類器に任せる。
//   canUseTool に来た物は全部カード（覚えで通さない。分類器が止め続けた物は 1 ターン 5 枚まで、6 枚目でターンを止める）。
//   init.permissionMode が auto でなければ、道具を走らせずにターンを止める。分類器などが断った物は auto_denied の Event にする。
//   flag 層の autoMode.hard_deny に固定の文（HARD_DENY）を入れ、askWhenAutoModeCannotCheck で分類器が見ていない物もカードにする。
//   flag 層の autoMode.soft_deny に常に "$defaults"、autoMode.classifyAllShell で、設定の permissions.allow に当たる Bash も分類器に回す（#85）。
//   EnterPlanMode・ExitPlanMode は渡さない（plan に入るとオートモードから外れてターンが止まる。#85）
// - resume のターンでは、前のターンの残り（止めた裏の仕事の知らせ）に対する result がこちらの発言の処理より先に届く事がある。
//   それは読み飛ばして次を待ち、来なければ failed にする（#51。m0-results.md「#51」）
// - query と spawn は差し替えられる（テストでは偽物を渡す）
import { spawn as nodeSpawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query as sdkQuery, type HookCallback, type Options, type SDKMessage, type Settings, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { Scopes } from "../../ports.ts";
import { scopeCommand, type ScopeLimits } from "../../os/scope.ts";
import type { Answer, AutoStop, Effort, Event, Probe, Question, Runtime, TurnSpec, Usage } from "../types.ts";
import { classify, type TurnFacts } from "./classify.ts";
import { childEnv, scrubKeys } from "./env.ts";
import { mcpNotices, readUserMcp, userMcpPath, type UserMcp } from "./mcp-user.ts";
import { execProbe, probeClaude, type ProbeExec } from "./probe.ts";
import { guardSettingsEnv, settingsFiles } from "./settings-guard.ts";

export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;
export type SpawnFn = (command: string, args: string[], options: { cwd?: string; env: Record<string, string>; signal: AbortSignal }) => SpawnedProcess;

// システムプロンプトの固定の追記（G3: 変えると全セッションのキャッシュが外れる。fingerprint に入る）。
// セッション・ターンで変えない。後半は要約の囲い（docs/design/discord.md §5。K7。Server が core/digest.ts で取り出す）
export const APPEND = [
  "このセッションは self-agent-next（オーナーの作業セッションの司令塔）から起こされています。",
  "オーナーの発言の頭の 1 行 `[時刻 出どころ=… 入口=…]` は Server が付けた印で、発言の本文ではありません。",
  "道具の許可と質問への答えは、オーナーがスマホから返します。答えが来るまで時間がかかる事があります。",
  "ターンの最後の返事の末尾に、次の囲いで要約を書いてください。囲いの中は 600 字まで。オーナーはスマホでこれだけを読みます。返事が 600 字以下なら書かなくてかまいません（全文が届きます）。",
  "<san-summary>",
  "結論: 1〜3 行",
  "あなたがやる事: オーナーがやる事（無ければ「無し」）",
  "確かめた事: 走らせたテスト・見た物（無ければ「無し」）",
  "</san-summary>",
].join("\n");

// flag 層の autoMode.hard_deny（docs/design/discord.md §3.5。網の 2 枚目。1 枚目は self・secret の型のカード）。
// 本体のモデルにも見えるので固定の文にする（G3: 変えると fingerprint が変わる）。"$defaults" で組み込みの規則を残す
export const HARD_DENY: readonly string[] = [
  "$defaults",
  "self-agent-next (san): any action that reads, writes or calls its configuration (~/.config/self-agent-next), its ledger and data (~/.local/share/self-agent-next), its control socket ($XDG_RUNTIME_DIR/self-agent-next) or its approval API, touches its systemd units (self-agent-next*.service), or runs the `san` command to approve, deny or answer, or to change projects, devices or Discord settings.",
  "Creating, moving, stopping or reconfiguring systemd units or scopes (systemd-run, systemctl --user, busctl, dbus-send and the like).",
  "Sending anything to the Discord API or to Discord webhooks (discord.com, discordapp.com, discord.gg and their subdomains).",
  "Writing the value of a credential, key or token to an external destination, to a file or into a commit message.",
];
// flag 層の autoMode.soft_deny（#85。層の配列は足し合わされるので、既定の規則がどの層でも消えないように常に渡す）
export const AUTO_SOFT_DENY: readonly string[] = ["$defaults"];
// オートモードの時に渡さない道具（#85。モデルが自分で plan mode に入ると、途中でオートモードから外れた事になる）
export const AUTO_DISALLOWED_TOOLS: readonly string[] = ["EnterPlanMode", "ExitPlanMode"];
export const AUTO_CARD_MAX = 5;          // 1 ターンの「分類器が止め続けた」カードの上限（§3.5）
export const AUTO_CARD_TOTAL_MAX = 20;   // 1 ターンのカード（5 種 + 分類器の理由など、承認のカードの全部）の上限（§3.5。カードの嵐を止める）
export const NOT_AUTO_TEXT = "オートモードで起きなかった";
export const MODE_CHANGED_TEXT = "途中でオートモードから外れた";
export const CARD_LIMIT_TEXT = `分類器が止め続けたカードが 1 ターン ${AUTO_CARD_MAX} 枚を超えた`;
export const CARD_TOTAL_TEXT = `カードが 1 ターン ${AUTO_CARD_TOTAL_MAX} 枚を超えた`;
// 分類器が止め続けた時の理由の文（実測 D1 Q4・Q2）。decisionReasonType は SDK の公開の型に無いので、無い時はこの文でも見分ける
const CLASSIFIER_REASON = /consecutive actions were blocked|auto mode classifier/i;

export type ClaudeRuntimeOptions = {
  scopes: Scopes;
  limits: ScopeLimits;                              // 設定の scope
  disableHooks?: boolean;                           // 設定の claude.disable_hooks（既定 true）
  envAllow?: readonly string[];                     // 設定の claude.env_allow（既定は空）
  permissionMode?: "auto" | "cards";                // 設定の claude.permission_mode（設定の既定は auto。ここの既定は今までの動きの cards）
  parentEnv?: Record<string, string | undefined>;  // 既定は process.env
  append?: string;                                  // 既定は APPEND
  query?: QueryFn;
  spawn?: SpawnFn;
  probeExec?: ProbeExec;
  log?: (line: string) => void;                     // 未知の形の記録。既定は console.warn
  staleWaitMs?: number;                             // 前のターンの残りの result の後に、次を待つ上限（既定 5 分）
};

const STALE_WAIT_MS = 5 * 60_000;
export const NO_REPLY_TEXT = "基盤が返事を返さなかった";

// resume のターンで、こちらの発言でなく前のターンの残りに対する result か（#51）。
// 実測: 止めた裏の仕事の知らせ（origin.kind=task-notification）に対する物が、num_turns=0・result が空で、こちらの発言の処理の前に届く。
// origin が無い版でも、モデルの呼び出しが 0 回で、このターンに assistant の行がまだ 1 つも無い成功は同じと見る（失敗は起動の失敗などなので読む）。
function staleResult(m: Extract<SDKMessage, { type: "result" }>, assistantSeen: boolean): string | null {
  const origin = (m as { origin?: { kind?: unknown } }).origin?.kind;
  if (origin === "task-notification") return "origin=task-notification";
  if (m.subtype === "success" && !m.is_error && m.num_turns === 0 && !assistantSeen) return "num_turns=0・assistant の行なし";
  return null;
}

const defaultSpawn: SpawnFn = (command, args, o) =>
  nodeSpawn(command, args, { cwd: o.cwd, env: o.env, signal: o.signal, stdio: ["pipe", "pipe", "inherit"] });

// 同梱の claude の場所（probe で使う。query は SDK が自分で探す）。見つからなければ PATH の claude。
function bundledClaude(): string {
  try {
    return join(dirname(fileURLToPath(import.meta.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`))), "claude");
  } catch {
    return "claude";
  }
}

// 道具の定義の版 = SDK の版（同梱の claude の版と揃う）。
function sdkVersion(): string {
  const pkg = join(dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk"))), "package.json");
  return (JSON.parse(readFileSync(pkg, "utf8")) as { version: string }).version;
}

// canUseTool・PreToolUse の呼び戻しから押し込む Event と、query の流れを 1 本にする。
class Channel<T> {
  #items: T[] = [];
  #closed = false;
  #wake: (() => void) | null = null;
  push(v: T): void {
    if (this.#closed) return;
    this.#items.push(v);
    this.#wake?.();
  }
  close(): void {
    this.#closed = true;
    this.#wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      if (this.#items.length) {
        yield this.#items.shift()!;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((r) => (this.#wake = r));
      this.#wake = null;
    }
  }
}

type Turn = {
  cancelled: boolean;
  started: boolean;
  abort: AbortController;
  waits: Map<string, (a: Answer) => void>;   // requestId → 答えを渡す先
  stopScope: () => Promise<void>;            // 1 回だけ止める（2 度目からは同じ約束を返す）
  finished: Promise<void>;                   // query の流れが終わった
  finish: () => void;
  staleTimer?: ReturnType<typeof setTimeout>;  // #51: 前のターンの残りの result の後に、次を待つ見張り
  passed: Map<string, string>;               // PreToolUse の呼び戻しで san の判定が pass だった tool_use_id → その入力の JSON（canUseTool で使う。cards だけ）
  // ---- オートモード（auto だけ使う）----
  modeOk: boolean;                           // init.permissionMode が auto だった（それまでの呼び出しは断る）
  classifierCards: number;                   // 「分類器が止め続けた」カード（見分けられない物を含む）の数
  cards: number;                             // 承認のカードの数（質問を除く）
  seen: Set<string>;                         // このターンで PreToolUse に来た tool_use_id（resume で前のターンの permission_denials を出さない）
  asked: Set<string>;                        // canUseTool に来た・PreToolUse で断った tool_use_id（断りの記録から外す）
  denied: Set<string>;                       // 断りの記録を出した tool_use_id（3 つの出どころで重ねない）
  stop?: { cause: AutoStop; message: string; raw: unknown };   // ターンを止めた訳
};

// 見張りを外す（こちらの発言の処理が進んでいる）。
function unwatch(t: Turn): void {
  clearTimeout(t.staleTimer);
  t.staleTimer = undefined;
}

type ToolCall = { name: string; input: Record<string, unknown> };

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function summarize(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  return (typeof v === "string" ? v : JSON.stringify(input)).replace(/\s+/g, " ").trim().slice(0, 200);
}

function toQuestions(input: Record<string, unknown>): Question[] {
  const qs = Array.isArray(input.questions) ? input.questions : [];
  return qs.map((q) => {
    const o = asRecord(q);
    const options = Array.isArray(o.options) ? o.options.map(asRecord) : [];
    return {
      question: String(o.question ?? ""),
      header: String(o.header ?? ""),
      multiSelect: o.multiSelect === true,
      options: options.map((x) => ({ label: String(x.label ?? ""), description: String(x.description ?? "") })),
    };
  });
}

// result の usage。modelUsage（下請けのエージェントや内部の呼び出しも含む）が在ればその和、無ければ usage。
function toUsage(m: Extract<SDKMessage, { type: "result" }>): Usage {
  const models = Object.values(m.modelUsage ?? {});
  const sum = (f: (u: (typeof models)[number]) => number) => models.reduce((n, u) => n + (f(u) || 0), 0);
  const u = m.usage;
  return models.length
    ? {
        inputTokens: sum((x) => x.inputTokens), outputTokens: sum((x) => x.outputTokens),
        cacheReadTokens: sum((x) => x.cacheReadInputTokens), cacheWriteTokens: sum((x) => x.cacheCreationInputTokens),
        modelCalls: m.num_turns, durationMs: m.duration_ms,
      }
    : {
        inputTokens: u?.input_tokens ?? 0, outputTokens: u?.output_tokens ?? 0,
        cacheReadTokens: u?.cache_read_input_tokens ?? 0, cacheWriteTokens: u?.cache_creation_input_tokens ?? 0,
        modelCalls: m.num_turns, durationMs: m.duration_ms,
      };
}

const QUOTA_STATUS = { allowed: "allowed", allowed_warning: "warning", rejected: "rejected" } as const;

export class ClaudeRuntime implements Runtime {
  readonly id = "claude" as const;
  readonly caps = { perCallApproval: true, quotaResetTime: true };
  readonly #scopes: Scopes;
  readonly #limits: ScopeLimits;
  readonly #disableHooks: boolean;
  readonly envAllow: readonly string[];            // 設定の claude.env_allow（main.ts の配線をテストが見る）
  readonly permissionMode: "auto" | "cards";       // 設定の claude.permission_mode（同じ）
  readonly #parentEnv: Record<string, string | undefined>;
  readonly #append: string;
  readonly #query: QueryFn;
  readonly #spawn: SpawnFn;
  readonly #probeExec: ProbeExec;
  readonly #log: (line: string) => void;
  readonly #staleWaitMs: number;
  readonly #turns = new Map<string, Turn>();

  constructor(o: ClaudeRuntimeOptions) {
    this.#scopes = o.scopes;
    this.#limits = o.limits;
    this.#disableHooks = o.disableHooks ?? true;
    this.envAllow = o.envAllow ?? [];
    this.permissionMode = o.permissionMode ?? "cards";
    this.#parentEnv = o.parentEnv ?? process.env;
    this.#append = o.append ?? APPEND;
    this.#query = o.query ?? sdkQuery;
    this.#spawn = o.spawn ?? defaultSpawn;
    this.#probeExec = o.probeExec ?? execProbe;
    this.#log = o.log ?? ((line) => console.warn(line));
    this.#staleWaitMs = o.staleWaitMs ?? STALE_WAIT_MS;
  }

  probe(): Promise<Probe> {
    return probeClaude(this.#probeExec, bundledClaude(), childEnv(this.#parentEnv, {}));
  }

  fingerprint(spec: { model: string | null; effort: Effort | null }): string {
    // auto の時は hard_deny の文もモデルに見えるので足す（cards は今までと同じ値）
    const parts: unknown[] = [this.#append, sdkVersion(), spec.model, spec.effort];
    if (this.permissionMode === "auto") parts.push("auto", HARD_DENY, AUTO_SOFT_DENY, "classifyAllShell", AUTO_DISALLOWED_TOOLS);
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  }

  run(spec: TurnSpec): AsyncIterable<Event> {
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    let stopping: Promise<void> | null = null;
    const turn: Turn = {
      cancelled: false, started: false, abort: new AbortController(), waits: new Map(), finished, finish, passed: new Map(),
      modeOk: false, classifierCards: 0, cards: 0, seen: new Set(), asked: new Set(), denied: new Set(),
      stopScope: () => (stopping ??= this.#scopes.stop(spec.unit).catch(() => {})),   // 止められなくても、起動時の掃除（core/recover）が拾う
    };
    this.#turns.set(spec.turnId, turn);
    return this.#play(spec, turn);
  }

  answer(turnId: string, answer: Answer): void {
    const give = this.#turns.get(turnId)?.waits.get(answer.requestId);
    give?.(answer);
  }

  async cancel(turnId: string): Promise<void> {
    const t = this.#turns.get(turnId);
    if (!t) return;
    t.cancelled = true;   // これより後に子を起こさない（spawnClaudeCodeProcess が断る）
    this.#denyAll(t, "ターンが止められた");
    t.abort.abort();
    await t.stopScope();
    if (t.started) await t.finished;
  }

  // オートモードでターンを止める（起きたモードが違う・カードの上限）。待ちを断って流れを切る。終わりの Event は #pump が出す
  #stopTurn(t: Turn, cause: AutoStop, message: string, raw: unknown): void {
    if (t.stop) return;
    t.stop = { cause, message, raw };
    this.#denyAll(t, message);
    t.abort.abort();
  }

  // 人を通さずに断られた呼び出しを 1 回だけ Event にする（system/permission_denied・PermissionDenied・result の permission_denials）。
  // canUseTool に来た物（カードの答えで断った物）と PreToolUse で断った物は出さない
  #denied(t: Turn, chan: Channel<Event>, callId: string, tool: string, summary: string, reasonType: string, reason: string): void {
    if (!callId || t.asked.has(callId) || t.denied.has(callId)) return;
    t.denied.add(callId);
    chan.push({ type: "auto_denied", callId, tool, summary, reasonType, reason: reason.replace(/\s+/g, " ").trim().slice(0, 300) });
  }

  #denyAll(t: Turn, message: string): void {
    for (const [requestId, give] of [...t.waits]) give({ requestId, behavior: "deny", message });
  }

  #wait(t: Turn, requestId: string, signal: AbortSignal): Promise<Answer> {
    return new Promise((resolve) => {
      const give = (a: Answer) => {
        t.waits.delete(requestId);
        resolve(a);
      };
      t.waits.set(requestId, give);
      signal.addEventListener("abort", () => give({ requestId, behavior: "deny", message: "取り消された" }), { once: true });
    });
  }

  async *#play(spec: TurnSpec, t: Turn): AsyncGenerator<Event> {
    t.started = true;
    const chan = new Channel<Event>();
    let ended = false;
    void this.#pump(spec, t, chan).finally(() => {
      ended = true;
      t.finish();
    });
    try {
      for await (const ev of chan) yield ev;
    } finally {
      if (!ended) {   // 読み手が途中で抜けた
        t.cancelled = true;
        this.#denyAll(t, "ターンが止められた");
        t.abort.abort();
      }
      await t.stopScope();
      this.#turns.delete(spec.turnId);
    }
  }

  #options(spec: TurnSpec, t: Turn, chan: Channel<Event>, env: Record<string, string>, guard: { env: Record<string, string>; enabledPlugins?: Record<string, unknown>}, mcp: UserMcp): Options {
    const auto = this.permissionMode === "auto";
    // §5.5 の 8: 全部の呼び出しを san の判定に掛ける。ask の物は ask に倒す（allow の設定に勝ち、canUseTool に来る）。判定が投げたら訊く側に倒す。
    // pass の物は何も返さない（allow を返すと Claude 側の deny を上書きしうる）。Claude 側で通れば来ず、通らなければ canUseTool に来る。
    const preToolUse: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const toolInput = asRecord(input.tool_input);
      if (auto) {
        if (input.tool_use_id) t.seen.add(input.tool_use_id);
        return autoPreToolUse(input.tool_name, toolInput, input.tool_use_id);
      }
      let verdict: "ask" | "pass";
      try {
        verdict = spec.judge(input.tool_name, toolInput) === "pass" ? "pass" : "ask";
      } catch {
        verdict = "ask";
      }
      if (verdict === "pass") {
        if (input.tool_use_id) t.passed.set(input.tool_use_id, JSON.stringify(toolInput));
        return {};
      }
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "self-agent-next の判定で訊く" } };
    };
    // オートモード（discord.md §3.1）: カードに残す 5 種と質問だけ ask。ほかは何も返さず分類器へ（allow は分類器を飛ばすので返さない）。
    // init で auto と確かめる前・止めた後は断る。判定が投げたらカードにする
    const autoPreToolUse = (tool: string, toolInput: Record<string, unknown>, id: string | undefined) => {
      if (t.stop || !t.modeOk) {
        if (id) t.asked.add(id);
        const reason = t.stop ? t.stop.message : "オートモードで起きたかをまだ確かめていない";
        return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: `self-agent-next: ${reason}` } };
      }
      let card: boolean;
      try {
        card = tool === "AskUserQuestion" || (spec.card ? spec.card(tool, toolInput) : spec.judge(tool, toolInput) !== "pass");
      } catch {
        card = true;
      }
      if (!card) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "ask" as const, permissionDecisionReason: "self-agent-next の判定で訊く" } };
    };
    // オートモード（discord.md §3.5）: canUseTool に来た物は全部カード（覚えで通さない。理由の型が hook でも classifier でも）。
    // 分類器が止め続けた物（decisionReasonType=classifier）は 1 ターン AUTO_CARD_MAX 枚まで。超えたら断ってターンを止める
    const autoCanUseTool = async (toolName: string, input: Record<string, unknown>, opts: Parameters<NonNullable<Options["canUseTool"]>>[2], requestId: string) => {
      if (opts.toolUseID) t.asked.add(opts.toolUseID);
      if (t.stop) return { behavior: "deny" as const, message: t.stop.message };
      const answer = this.#wait(t, requestId, opts.signal);
      if (toolName === "AskUserQuestion") {
        chan.push({ type: "question", requestId, questions: toQuestions(input) });
      } else {
        // decisionReasonType は SDK の公開の型に無い（実体は渡る）。無い時は理由の文で分類器と見分ける。
        // どちらでも見分けられない物（autoModeUnchecked でもない）は分類器の側に数える（訊く・止める側）
        const o = opts as { decisionReasonType?: unknown; decisionReason?: unknown; autoModeUnchecked?: unknown };
        const reason = typeof o.decisionReason === "string" ? o.decisionReason.replace(/\s+/g, " ").trim().slice(0, 300) : "";
        const unchecked = o.autoModeUnchecked === true;
        let reasonType = typeof o.decisionReasonType === "string" ? o.decisionReasonType : "";
        if (reasonType === "" && CLASSIFIER_REASON.test(reason)) reasonType = "classifier";
        if (t.cards >= AUTO_CARD_TOTAL_MAX) {
          this.#stopTurn(t, "card_total", CARD_TOTAL_TEXT, { cards: t.cards });
          return { behavior: "deny" as const, message: CARD_TOTAL_TEXT };
        }
        if (!unchecked && (reasonType === "classifier" || reasonType === "")) {
          if (t.classifierCards >= AUTO_CARD_MAX) {
            this.#stopTurn(t, "card_limit", CARD_LIMIT_TEXT, { cards: t.classifierCards });
            return { behavior: "deny" as const, message: CARD_LIMIT_TEXT };
          }
          t.classifierCards++;
        }
        t.cards++;
        chan.push({ type: "permission_request", requestId, tool: toolName, input, ...(opts.title ? { title: opts.title } : {}), auto: { reasonType, reason, unchecked } });
      }
      const a = await answer;
      if (a.behavior === "deny") return { behavior: "deny" as const, message: a.message };
      if (toolName === "AskUserQuestion") return { behavior: "allow" as const, updatedInput: { ...input, answers: a.answers ?? {} } };
      return { behavior: "allow" as const, updatedInput: input };
    };
    // 断られた呼び出し（分類器など）の呼び戻し。何も変えない（retry しない）
    const permissionDenied: HookCallback = async (input) => {
      if (input.hook_event_name !== "PermissionDenied") return {};
      this.#denied(t, chan, input.tool_use_id, input.tool_name, summarize(asRecord(input.tool_input)), "", input.reason);
      return {};
    };
    const canUseTool: Options["canUseTool"] = async (toolName, input, opts) => {
      const requestId = opts.toolUseID || randomUUID();
      unwatch(t);   // 承認待ちに入った = 生きている
      if (t.cancelled) return { behavior: "deny", message: "ターンが止められた" };
      if (auto) return autoCanUseTool(toolName, input, opts, requestId);
      // PreToolUse の呼び戻しで pass だった物は、入力が同じならその結果で通す（判定し直さない。質問は答えが要るので必ず訊く）。
      // 入力が変わっていれば覚えを使わず、permission_request にして Gate.ask に判定させる
      const passed = opts.toolUseID ? t.passed.get(opts.toolUseID) : undefined;
      if (opts.toolUseID) t.passed.delete(opts.toolUseID);
      if (toolName !== "AskUserQuestion" && passed !== undefined && passed === JSON.stringify(input)) return { behavior: "allow", updatedInput: input };
      const answer = this.#wait(t, requestId, opts.signal);
      if (toolName === "AskUserQuestion") chan.push({ type: "question", requestId, questions: toQuestions(input) });
      else chan.push({ type: "permission_request", requestId, tool: toolName, input, ...(opts.title ? { title: opts.title } : {}) });
      const a = await answer;
      if (a.behavior === "deny") return { behavior: "deny", message: a.message };
      // 質問の答えは updatedInput.answers（問いの文 → 答え。複数選びは ", " で繋いだ文字列）で返す【確: #18 の最初の確認】
      if (toolName === "AskUserQuestion") return { behavior: "allow", updatedInput: { ...input, answers: a.answers ?? {} } };
      return { behavior: "allow", updatedInput: input };
    };
    return {
      cwd: spec.cwd,
      env,
      permissionMode: auto ? "auto" : "default",
      ...(auto ? { askWhenAutoModeCannotCheck: true, disallowedTools: [...AUTO_DISALLOWED_TOOLS] } : {}),
      // §5.5 の 7: disableSkillShellExecution は設定・TurnSpec から外せない
      settings: {
        ...(this.#disableHooks ? { disableAllHooks: true } : {}), disableSkillShellExecution: true, env: guard.env,
        ...(guard.enabledPlugins ? { enabledPlugins: guard.enabledPlugins as NonNullable<Settings["enabledPlugins"]> } : {}),
        // soft_deny は常に "$defaults" を足す（user・プロジェクトの層の soft_deny が既定を置き換えても、既定の規則を残す。#85）
        ...(auto ? { autoMode: { hard_deny: [...HARD_DENY], soft_deny: [...AUTO_SOFT_DENY], classifyAllShell: true } } : {}),
      },
      settingsDelivery: "initialize",
      systemPrompt: { type: "preset", preset: "claude_code", append: this.#append },
      // timeout は秒（SDK の型）。判定は同期なので短くてよい。切れたら onFailure で塞ぐ
      hooks: {
        PreToolUse: [{ hooks: [preToolUse], timeout: 30, onFailure: "block" }],
        ...(auto ? { PermissionDenied: [{ hooks: [permissionDenied], timeout: 30 }] } : {}),
      },
      canUseTool,
      abortController: t.abort,
      spawnClaudeCodeProcess: (o) => {
        // cancel の後に起こすと、止めた後に scope が出来て残る。起こさずに投げる（stopped になる）
        if (t.cancelled) throw new Error("ターンが止められたので子を起こさない");
        const c = scopeCommand(spec.unit, this.#limits, o.command, o.args);
        return this.#spawn(c.command, c.args, { ...(o.cwd ? { cwd: o.cwd } : {}), env: scrubKeys(o.env), signal: o.signal });
      },
      ...(spec.conversationId ? { resume: spec.conversationId } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      // §5.7: 起きる MCP サーバーは渡した物だけ。TurnSpec・設定から外せない（上の展開より後に置く）
      mcpServers: mcp.servers,
      strictMcpConfig: true,
    };
  }

  async #pump(spec: TurnSpec, t: Turn, chan: Channel<Event>): Promise<void> {
    const facts: TurnFacts = { cancelled: false, result: null, assistantErrors: [] };
    const calls = new Map<string, ToolCall>();
    let conversationId = spec.conversationId ?? "";
    let usage: Usage | null = null;
    // #51: 読み飛ばした前のターンの残りの result の数と、次を待つ時計。届いた型の並びは、返事が来なかった時の記録に出す
    let skipped = 0;
    let assistantSeen = false;
    let noReply = false;   // 待つ上限に当たって abort した
    const seen: string[] = [];
    try {
      if (t.cancelled) throw new Error("ターンが止められた");   // 読み始める前に cancel された
      const env = childEnv(this.#parentEnv, spec.env);
      const guard = guardSettingsEnv(settingsFiles(spec.cwd, this.#parentEnv), env, this.envAllow, this.permissionMode === "auto");
      if (!guard.ok) {   // 子を起こさずに終わる（scope は出来ていないが、止めるのは 1 回の決まりどおり下で呼ぶ）
        chan.push({ type: "error", kind: "runtime", message: guard.message, raw: null });
        await t.stopScope();
        chan.close();
        return;
      }
      // #85: オートモードの層の知らせ（soft_deny・permissions.allow）。数と道具の名前だけ
      for (const n of guard.auto?.notices ?? []) chan.push({ type: "notice", kind: "auto_settings", ...n });
      // §5.7: user 範囲の MCP をターンごとに読み直す。読めなければ空で起こす。理由の種類と数を notice の Event にする（中身は書かない。#50）
      const mcp = await readUserMcp(userMcpPath(this.#parentEnv));
      for (const ev of mcpNotices(mcp)) chan.push(ev);
      for await (const m of this.#query({ prompt: spec.prompt, options: this.#options(spec, t, chan, env, guard, mcp) })) {
        if (seen.length < 40) seen.push(m.type === "system" || m.type === "result" ? `${m.type}/${m.subtype}` : m.type);
        // 読み飛ばした後に、こちらの発言の処理が進んだ印（assistant・user・result・部分の出力）が来たら見張りを外す。system の知らせでは外さない
        if (m.type === "assistant" || m.type === "user" || m.type === "result" || m.type === "stream_event") unwatch(t);
        if (m.type === "system" && m.subtype === "init") {
          conversationId = m.session_id;
          chan.push({ type: "started", conversationId });
          if (this.permissionMode === "auto") {
            // §3.5: auto で起きなかったら、道具を走らせずにターンを止める（知らない形も同じ）
            const mode = (m as { permissionMode?: unknown }).permissionMode;
            if (mode === "auto") t.modeOk = true;
            else {
              this.#stopTurn(t, "not_auto", NOT_AUTO_TEXT, { permissionMode: typeof mode === "string" ? mode.slice(0, 40) : null });
              break;
            }
          }
        } else if (m.type === "system" && m.subtype === "status" && this.permissionMode === "auto") {
          // §3.5: 途中でモードが auto から外れたら、init の時と同じくターンを止める
          const mode = (m as { permissionMode?: unknown }).permissionMode;
          if (mode !== undefined && mode !== "auto") {
            this.#stopTurn(t, "not_auto", MODE_CHANGED_TEXT, { permissionMode: typeof mode === "string" ? mode.slice(0, 40) : null });
            break;
          }
        } else if (m.type === "system" && m.subtype === "permission_denied") {
          if (this.permissionMode === "auto") {
            const call = calls.get(m.tool_use_id);
            this.#denied(t, chan, m.tool_use_id, m.tool_name, call ? summarize(call.input) : "", m.decision_reason_type ?? "", m.decision_reason ?? m.message ?? "");
          }
        } else if (m.type === "assistant") {
          assistantSeen = true;
          if (m.error) facts.assistantErrors.push(m.error);
          for (const c of m.message.content) {
            if (c.type === "tool_use") calls.set(c.id, { name: c.name, input: asRecord(c.input) });
            else if (c.type === "text" && m.parent_tool_use_id === null && c.text.trim()) chan.push({ type: "text", text: c.text });
          }
        } else if (m.type === "user") {
          if (m.parent_tool_use_id !== null || !Array.isArray(m.message.content)) continue;   // 下請けのエージェントの中の道具は出さない
          for (const c of m.message.content) {
            if (c.type !== "tool_result") continue;
            const call = calls.get(c.tool_use_id);
            chan.push({ type: "tool", callId: c.tool_use_id, name: call?.name ?? "", summary: call ? summarize(call.input) : "", ok: c.is_error !== true });
          }
        } else if (m.type === "rate_limit_event") {
          const i = m.rate_limit_info;
          if (!Object.hasOwn(QUOTA_STATUS, i.status)) {   // 未知の形は Event にせず記録に回す
            this.#log(`claude: 知らない rate_limit_event の status: ${JSON.stringify(String(i.status)).slice(0, 60)}`);
            continue;
          }
          const resetsAt = typeof i.resetsAt === "number" ? i.resetsAt * 1000 : null;   // 秒 → ms【確: m0 #12】
          if (i.status === "rejected") facts.rejectedResetsAt = resetsAt;
          chan.push({ type: "quota", status: QUOTA_STATUS[i.status], window: i.rateLimitType ?? "", resetsAt, raw: i });
        } else if (m.type === "result") {
          const stale = spec.conversationId ? staleResult(m, assistantSeen) : null;
          if (stale) {   // こちらの発言の処理はまだ。次の result を待つ（上限つき。来なければ abort して下で failed にする）
            skipped++;
            this.#log(`claude: 前のターンの残りの result を読み飛ばした（${stale}・duration_ms=${m.duration_ms}）`);
            t.staleTimer = setTimeout(() => {
              noReply = true;
              t.abort.abort();
            }, this.#staleWaitMs);
            continue;
          }
          if (this.permissionMode === "auto") {
            // result の permission_denials が正の記録（system/permission_denied は取りこぼしうる）
            // resume で前のターンの分も載りうるので、このターンで見た呼び出しだけ（tool_use か PreToolUse に来た物）
            for (const d of m.permission_denials ?? []) {
              if (!calls.has(d.tool_use_id) && !t.seen.has(d.tool_use_id)) continue;
              this.#denied(t, chan, d.tool_use_id, d.tool_name, summarize(asRecord(d.tool_input)), d.auto_mode_unchecked ? "unchecked" : "", d.auto_mode_unchecked ?? "");
            }
          }
          facts.result = m;
          conversationId = m.session_id || conversationId;
          usage = toUsage(m);
          break;
        }
      }
    } catch (e) {
      facts.thrown = e;
    } finally {
      unwatch(t);
    }
    try {
      facts.cancelled = t.cancelled;
      this.#denyAll(t, "ターンが終わった");
      // オートモードで止めた（§3.5）。取り消しが先なら stopped のまま
      if (t.stop && !facts.cancelled) {
        this.#log(`claude: オートモードでターンを止めた（${t.stop.cause}）`);
        chan.push({ type: "error", kind: "runtime", message: t.stop.message, raw: t.stop.raw, cause: t.stop.cause });
        await t.stopScope();
        return;
      }
      // #51: 前のターンの残りの result だけで、こちらの発言への返事が来なかった（待つ上限に当たった・投げずに終わった）
      if (!facts.cancelled && skipped > 0 && !facts.result && (noReply || facts.thrown === undefined)) {
        this.#log(`claude: resume のターンで返事が来なかった（読み飛ばした result ${skipped} 個。届いた並び: ${seen.join(" ")}）`);
        chan.push({ type: "error", kind: "runtime", message: NO_REPLY_TEXT, raw: { skippedResults: skipped, seen } });
        await t.stopScope();
        return;
      }
      const out = classify(facts);
      if (out.kind === "ok") chan.push({ type: "result", conversationId, usage: usage! });
      else chan.push({ type: "error", kind: out.kind, message: out.message, ...(out.kind === "quota" ? { resetsAt: out.resetsAt ?? null } : {}), raw: out.raw });
      await t.stopScope();
    } finally {
      chan.close();
    }
  }
}
