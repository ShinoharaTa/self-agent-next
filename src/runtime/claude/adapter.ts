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
import type { Answer, Effort, Event, Probe, Question, Runtime, TurnSpec, Usage } from "../types.ts";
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

export type ClaudeRuntimeOptions = {
  scopes: Scopes;
  limits: ScopeLimits;                              // 設定の scope
  disableHooks?: boolean;                           // 設定の claude.disable_hooks（既定 true）
  envAllow?: readonly string[];                     // 設定の claude.env_allow（既定は空）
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
  passed: Map<string, string>;               // PreToolUse の呼び戻しで san の判定が pass だった tool_use_id → その入力の JSON（canUseTool で使う）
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
    return createHash("sha256").update(JSON.stringify([this.#append, sdkVersion(), spec.model, spec.effort])).digest("hex");
  }

  run(spec: TurnSpec): AsyncIterable<Event> {
    const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
    let stopping: Promise<void> | null = null;
    const turn: Turn = {
      cancelled: false, started: false, abort: new AbortController(), waits: new Map(), finished, finish, passed: new Map(),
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

  #options(spec: TurnSpec, t: Turn, chan: Channel<Event>, env: Record<string, string>, guard: { env: Record<string, string>; enabledPlugins?: Record<string, unknown> }, mcp: UserMcp): Options {
    // §5.5 の 8: 全部の呼び出しを san の判定に掛ける。ask の物は ask に倒す（allow の設定に勝ち、canUseTool に来る）。判定が投げたら訊く側に倒す。
    // pass の物は何も返さない（allow を返すと Claude 側の deny を上書きしうる）。Claude 側で通れば来ず、通らなければ canUseTool に来る。
    const preToolUse: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const toolInput = asRecord(input.tool_input);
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
    const canUseTool: Options["canUseTool"] = async (toolName, input, opts) => {
      const requestId = opts.toolUseID || randomUUID();
      unwatch(t);   // 承認待ちに入った = 生きている
      if (t.cancelled) return { behavior: "deny", message: "ターンが止められた" };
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
      permissionMode: "default",
      // §5.5 の 7: disableSkillShellExecution は設定・TurnSpec から外せない
      settings: {
        ...(this.#disableHooks ? { disableAllHooks: true } : {}), disableSkillShellExecution: true, env: guard.env,
        ...(guard.enabledPlugins ? { enabledPlugins: guard.enabledPlugins as NonNullable<Settings["enabledPlugins"]> } : {}),
      },
      settingsDelivery: "initialize",
      systemPrompt: { type: "preset", preset: "claude_code", append: this.#append },
      // timeout は秒（SDK の型）。判定は同期なので短くてよい。切れたら onFailure で塞ぐ
      hooks: { PreToolUse: [{ hooks: [preToolUse], timeout: 30, onFailure: "block" }] },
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
      const guard = guardSettingsEnv(settingsFiles(spec.cwd, this.#parentEnv), env, this.envAllow);
      if (!guard.ok) {   // 子を起こさずに終わる（scope は出来ていないが、止めるのは 1 回の決まりどおり下で呼ぶ）
        chan.push({ type: "error", kind: "runtime", message: guard.message, raw: null });
        await t.stopScope();
        chan.close();
        return;
      }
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
