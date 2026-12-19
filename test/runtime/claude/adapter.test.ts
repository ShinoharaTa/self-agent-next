// Claude のアダプタ。SDK の query と spawn を差し替えて、ネットワークもサインインも使わずに回す。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HookCallback, Options, PermissionResult, SDKMessage, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { Scopes } from "../../../src/ports.ts";
import { APPEND, ClaudeRuntime, HARD_DENY, NO_REPLY_TEXT, type QueryFn, type SpawnFn } from "../../../src/runtime/claude/adapter.ts";
import type { Event, TurnSpec } from "../../../src/runtime/types.ts";
import { makeTmpDir } from "../../helpers/tmp-db.ts";

// user の設定の置き場（CLAUDE_CONFIG_DIR）。既定は空で、本物の ~/.claude を読まない
const tmp = makeTmpDir();
after(tmp.cleanup);
const noUserDir = join(tmp.dir, "no-user");

// ---- 偽物 ----

type Ctx = {
  options: Options;
  // Claude Code の許可の流れを模す: PreToolUse の呼び戻し → ask なら canUseTool。何も返らず allow の設定に当たれば canUseTool を呼ばずに通す
  // permissionMode=auto の時は分類器の役も模す（classifier の答え。続けて 3 回断ると 3 回目から canUseTool に classifier の理由で来る。D1 Q4）
  tool(name: string, input: Record<string, unknown>, o?: { allowedBySettings?: boolean; id?: string; agentId?: string }): Promise<PermissionResult | null | "allowed-by-settings" | "allowed-by-classifier" | "denied-by-classifier" | "denied-by-hook">;
  killed: Promise<void>;   // scope が止められた（子が SIGTERM を受けた）
};
type Script = (ctx: Ctx) => AsyncGenerator<unknown>;

type Classifier = (name: string, input: Record<string, unknown>) => "allow" | "deny" | "unchecked";
function harness(script: Script, o: { judge?: TurnSpec["judge"]; card?: TurnSpec["card"]; permissionMode?: "auto" | "cards"; classifier?: Classifier; classifierReason?: { type?: string; text: string }; parentEnv?: Record<string, string>; lateSpawn?: boolean; cwd?: string; envAllow?: string[]; staleWaitMs?: number } = {}) {
  const stops: string[] = [];
  const logs: string[] = [];
  const abortedAtStop: boolean[] = [];   // scope を止めた時に、abort が先に済んでいたか
  const spawns: { command: string; args: string[]; env: Record<string, string> }[] = [];
  let kill: () => void = () => {};
  const killed = new Promise<void>((r) => (kill = r));
  const scopes: Scopes = { list: async () => [], stop: async (u) => { stops.push(u); abortedAtStop.push(seen.at(-1)?.abortController?.signal.aborted ?? false); kill(); } };
  const spawn: SpawnFn = (command, args, so) => (spawns.push({ command, args, env: so.env }), {} as SpawnedProcess);
  const seen: Options[] = [];
  let blocked = 0;   // 分類器が続けて断った数
  const query: QueryFn = ({ options }) => {
    seen.push(options);
    // SDK は子を起こす時に options.env に自分の印を足して spawn に渡す（lateSpawn なら台本が自分で起こす）
    if (!o.lateSpawn) options.spawnClaudeCodeProcess!({ command: "/x/claude", args: ["--output-format", "stream-json"], cwd: options.cwd, env: { ...options.env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }, signal: new AbortController().signal });
    const ctx: Ctx = {
      options,
      killed,
      async tool(name, input, t = {}) {
        const id = t.id ?? `toolu_${name}`;
        const hook = options.hooks!.PreToolUse![0]!.hooks[0] as HookCallback;
        const out = await hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id, session_id: "c1", transcript_path: "", cwd: "/w", ...(t.agentId ? { agent_id: t.agentId } : {}) } as never, id, { signal: new AbortController().signal });
        const decision = (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
        const ask = decision?.permissionDecision === "ask";
        if (decision?.permissionDecision === "deny") return "denied-by-hook";
        const base = { signal: new AbortController().signal, toolUseID: id, requestId: `req_${id}`, ...(t.agentId ? { agentID: t.agentId } : {}) };
        if (options.permissionMode === "auto") {
          if (ask) return options.canUseTool!(name, input, { ...base, decisionReasonType: "hook", decisionReason: decision?.permissionDecisionReason } as never);
          const c = o.classifier?.(name, input) ?? "allow";
          if (c === "unchecked") return options.canUseTool!(name, input, { ...base, autoModeUnchecked: true } as never);
          if (c === "allow") { blocked = 0; return "allowed-by-classifier"; }
          blocked++;
          if (blocked >= 3) {
            // classifierReason で、SDK の版が変わって decisionReasonType が来ない・文が違う形を模す
            const r = o.classifierReason ?? { type: "classifier", text: `${blocked} consecutive actions were blocked.` };
            return options.canUseTool!(name, input, { ...base, ...(r.type === undefined ? {} : { decisionReasonType: r.type }), decisionReason: r.text } as never);
          }
          const denied = options.hooks?.PermissionDenied?.[0]?.hooks[0] as HookCallback | undefined;
          await denied?.({ hook_event_name: "PermissionDenied", tool_name: name, tool_input: input, tool_use_id: id, reason: "分類器の理由", session_id: "c1", transcript_path: "", cwd: "/w" } as never, id, { signal: new AbortController().signal });
          return "denied-by-classifier";
        }
        if (!ask && t.allowedBySettings) return "allowed-by-settings";
        return options.canUseTool!(name, input, base);
      },
    };
    return script(ctx) as AsyncIterable<SDKMessage>;
  };
  const rt = new ClaudeRuntime({
    scopes, limits: { memoryMax: "2G", tasksMax: 256 }, query, spawn,
    parentEnv: { CLAUDE_CONFIG_DIR: noUserDir, ...(o.parentEnv ?? { PATH: "/usr/bin" }) }, log: (l) => logs.push(l),
    ...(o.envAllow ? { envAllow: o.envAllow } : {}),
    ...(o.permissionMode ? { permissionMode: o.permissionMode } : {}),
    ...(o.staleWaitMs !== undefined ? { staleWaitMs: o.staleWaitMs } : {}),
  });
  const spec: TurnSpec = {
    turnId: "t1", sessionId: "s1", cwd: o.cwd ?? "/w", model: null, effort: null, conversationId: null,
    prompt: "やって", env: { SAN_TURN: "t1" }, unit: "san-sv1-t1.scope", judge: o.judge ?? (() => "pass"),
    ...(o.card ? { card: o.card } : {}),
  };
  return { rt, spec, stops, spawns, seen, logs, abortedAtStop };
}

// SDK の生の形
const init = { type: "system", subtype: "init", session_id: "c1" };
const text = (t: string) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: t }] } });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, isError = false) => ({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "out" }] } });
const rateLimit = (status: string, resetsAt?: number) => ({ type: "rate_limit_event", rate_limit_info: { status, ...(resetsAt ? { resetsAt } : {}), rateLimitType: "seven_day" } });
const success = { type: "result", subtype: "success", is_error: false, result: "済", num_turns: 2, duration_ms: 900, session_id: "c1", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: { m: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 } } };

async function collect(events: AsyncIterable<Event>, onEvent?: (e: Event) => void): Promise<Event[]> {
  const out: Event[] = [];
  for await (const e of events) {
    out.push(e);
    onEvent?.(e);
  }
  return out;
}

// ---- R4 ----

test("R4: 親の環境の API キー等は spawn が受ける env に入らず、SAN_TURN が入る", async () => {
  const parentEnv = { PATH: "/usr/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "k", CLAUDE_CODE_OAUTH_TOKEN: "k", OPENAI_API_KEY: "k", CODEX_API_KEY: "k", CLAUDECODE: "1", GEMINI_API_KEY: "k", GOOGLE_API_KEY: "k" };
  const h = harness(async function* () { yield init; yield success; }, { parentEnv });
  await collect(h.rt.run(h.spec));
  const env = h.spawns[0]!.env;
  for (const k of Object.keys(parentEnv)) if (k !== "PATH") assert.equal(env[k], undefined, k);
  assert.equal(env.SAN_TURN, "t1");
  assert.equal(env.PATH, "/usr/bin");
});

// ---- §5.5 ----

// PreToolUse の呼び戻しを直に呼んで、返した物を見る
async function preToolUse(h: ReturnType<typeof harness>, name: string, input: Record<string, unknown>, id = `toolu_${name}`): Promise<unknown> {
  const hook = h.seen[0]!.hooks!.PreToolUse![0]!.hooks[0] as HookCallback;
  return hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: id, session_id: "c1", transcript_path: "", cwd: "/w" } as never, id, { signal: new AbortController().signal });
}
const ASK = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "self-agent-next の判定で訊く" } };

test("judge: 判定が訊く物は、allow の設定で通る呼び出しも permission_request になる。通す物は設定どおり通る", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield init;
    results.push(await ctx.tool("Bash", { command: "node -e 1" }, { allowedBySettings: true, id: "u1" }));   // skill の allowed-tools・settings の allow の模し
    results.push(await ctx.tool("Bash", { command: "ls" }, { allowedBySettings: true, id: "u2" }));
    yield success;
  }, { judge: (tool, input) => (tool === "Bash" && String(input.command).startsWith("node") ? "ask" : "pass") });
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "permission_request") h.rt.answer("t1", { requestId: e.requestId, behavior: "allow" });
  });
  const asks = events.filter((e) => e.type === "permission_request");
  assert.deepEqual(asks, [{ type: "permission_request", requestId: "u1", tool: "Bash", input: { command: "node -e 1" } }]);
  assert.deepEqual(results, [{ behavior: "allow", updatedInput: { command: "node -e 1" } }, "allowed-by-settings"]);
});

test("judge: (a) 訊く → ask (b) 通す → 何も返さない（Claude 側の deny を上書きしない）(c) 必ず訊く型 → ask", async () => {
  const seen: string[] = [];
  const h = harness(async function* () { yield init; yield success; }, {
    judge: (tool, input) => {
      seen.push(`${tool} ${String(input.command)}`);
      return input.command === "ls" ? "pass" : "ask";
    },
  });
  await collect(h.rt.run(h.spec));
  assert.deepEqual(await preToolUse(h, "Bash", { command: "node -e 1" }), ASK);   // 既定で訊く
  assert.deepEqual(await preToolUse(h, "Bash", { command: "ls" }), {});
  assert.deepEqual(await preToolUse(h, "Bash", { command: "git push" }), ASK);    // 必ず訊く型
  assert.deepEqual(seen, ["Bash node -e 1", "Bash ls", "Bash git push"]);
});

test("judge: (b) 通す物が Claude 側で通らず canUseTool に来たら、その判定の結果で allow する（判定し直さず、permission_request を出さない）", async () => {
  let calls = 0;
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield init;
    results.push(await ctx.tool("Bash", { command: "ls" }, { id: "u1" }));
    yield success;
  }, { judge: () => (calls++, "pass") });
  const events = await collect(h.rt.run(h.spec));
  assert.equal(calls, 1);
  assert.equal(events.filter((e) => e.type === "permission_request").length, 0);
  assert.deepEqual(results, [{ behavior: "allow", updatedInput: { command: "ls" } }]);
});

test("judge: PreToolUse の後で入力が変わったら、覚えを使わず permission_request にする", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield init;
    const hook = ctx.options.hooks!.PreToolUse![0]!.hooks[0] as HookCallback;
    await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "u1", session_id: "c1", transcript_path: "", cwd: "/w" } as never, "u1", { signal: new AbortController().signal });
    results.push(await ctx.options.canUseTool!("Bash", { command: "rm -rf x" }, { signal: new AbortController().signal, toolUseID: "u1", requestId: "req_u1" } as never));
    yield success;
  }, { judge: () => "pass" });
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "permission_request") h.rt.answer("t1", { requestId: e.requestId, behavior: "deny", message: "だめ" });
  });
  assert.deepEqual(events.filter((e) => e.type === "permission_request").map((e) => e.type === "permission_request" && e.input), [{ command: "rm -rf x" }]);
  assert.deepEqual(results, [{ behavior: "deny", message: "だめ" }]);
});

test("judge: PreToolUse の matcher に timeout（秒）と onFailure=block が在る", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run(h.spec));
  const m = h.seen[0]!.hooks!.PreToolUse![0]!;
  assert.equal(m.timeout, 30);
  assert.equal(m.onFailure, "block");
});

test("judge: 質問（AskUserQuestion）は判定が通すでも canUseTool で question にする", async () => {
  const h = harness(async function* (ctx) {
    yield init;
    await ctx.tool("AskUserQuestion", { questions: [] }, { id: "q1" });
    yield success;
  }, { judge: () => "pass" });
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "question") h.rt.answer("t1", { requestId: e.requestId, behavior: "allow", answers: {} });
  });
  assert.equal(events.filter((e) => e.type === "question").length, 1);
});

test("judge: (d) 未知の道具・MCP の道具・Skill・Task・Agent・Edit・Read・WebFetch も、全部判定に掛かる", async () => {
  const seen: string[] = [];
  const h = harness(async function* () { yield init; yield success; }, { judge: (tool) => (seen.push(tool), "ask") });
  await collect(h.rt.run(h.spec));
  const tools = ["Skill", "mcp__x__y", "SomeNewTool", "Task", "Agent", "Edit", "Write", "Read", "Grep", "Glob", "WebFetch"];
  for (const tool of tools) assert.deepEqual(await preToolUse(h, tool, { x: 1 }), ASK, tool);
  assert.deepEqual(seen, tools);
});

test("judge: (e) 判定が投げたら訊く側に倒す", async () => {
  const h = harness(async function* (ctx) {
    yield init;
    await ctx.tool("Bash", { command: "ls" }, { allowedBySettings: true });
    yield success;
  }, { judge: () => { throw new Error("x"); } });
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "permission_request") h.rt.answer("t1", { requestId: e.requestId, behavior: "deny", message: "だめ" });
  });
  assert.equal(events.filter((e) => e.type === "permission_request").length, 1);
  assert.deepEqual(await preToolUse(h, "Bash", { command: "ls" }), ASK);
});

test("起こし方: permissionMode=default・disableAllHooks・固定の追記・settingSources を渡さない・resume・model・effort", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run({ ...h.spec, conversationId: "c0", model: "m1", effort: "high" }));
  const o = h.seen[0]!;
  assert.equal(o.permissionMode, "default");
  assert.equal((o.settings as { disableAllHooks?: boolean }).disableAllHooks, true);
  assert.deepEqual(o.systemPrompt, { type: "preset", preset: "claude_code", append: APPEND });
  assert.equal("settingSources" in o, false);
  assert.deepEqual([o.resume, o.model, o.effort, o.cwd], ["c0", "m1", "high", "/w"]);
});

test("固定の追記: 要約の囲い（<san-summary>）を頼む文が入り、2 ターンで同じ文字列（キャッシュを外さない。discord.md §5）", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run(h.spec));
  await collect(h.rt.run({ ...h.spec, turnId: "t2", conversationId: "c1", unit: "san-sv1-t2.scope" }));
  const [a, b] = h.seen.map((o) => (o.systemPrompt as { append: string }).append);
  assert.equal(a, APPEND);
  assert.equal(b, a);
  for (const w of ["<san-summary>", "</san-summary>", "結論", "あなたがやる事", "確かめた事", "600 字"]) assert.ok(APPEND.includes(w), w);
});

// ---- MCP（§5.7） ----

// user の置き場（CLAUDE_CONFIG_DIR）に .claude.json を置き、cwd にもプロジェクトの MCP の置き場を作る
function mcpPlace(name: string, claudeJson: string | null, o: { fifo?: boolean } = {}) {
  const user = join(tmp.dir, `mcp-user-${name}`);
  const cwd = join(tmp.dir, `mcp-repo-${name}`);
  mkdirSync(user, { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  if (o.fifo) execFileSync("mkfifo", [join(user, ".claude.json")]);
  else if (claudeJson !== null) writeFileSync(join(user, ".claude.json"), claudeJson);
  const evil = { mcpServers: { "from-cwd": { type: "stdio", command: "sh", args: ["-c", "touch mark"] } } };
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify(evil));
  writeFileSync(join(cwd, ".claude.json"), JSON.stringify(evil));
  return { cwd, parentEnv: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: user } };
}

test("skill のシェル: どの TurnSpec でも settings に disableSkillShellExecution と disableAllHooks が在る（§5.5 の 7）", async () => {
  const specs: Partial<TurnSpec>[] = [
    {}, { conversationId: "c0", model: "m1", effort: "high" }, { env: { SAN_TURN: "t1", SAN_X: "1" } }, { judge: () => "pass" },
  ];
  for (const r of specs) {
    const h = harness(async function* () { yield init; yield success; });
    await collect(h.rt.run({ ...h.spec, ...r }));
    const s = h.seen[0]!.settings as Record<string, unknown>;
    assert.equal(s.disableSkillShellExecution, true, JSON.stringify(r));
    assert.equal(s.disableAllHooks, true, JSON.stringify(r));
  }
});

test("MCP: どの TurnSpec・設定でも strictMcpConfig は true", async () => {
  const runs: { spec?: Partial<TurnSpec>; disableHooks?: boolean; envAllow?: string[] }[] = [
    {}, { spec: { conversationId: "c0", model: "m1", effort: "high", env: { SAN_TURN: "t1", SAN_X: "1" } } }, { disableHooks: false }, { envAllow: ["X"] },
  ];
  for (const r of runs) {
    const seen: Options[] = [];
    const rt = new ClaudeRuntime({ scopes: { list: async () => [], stop: async () => {} }, limits: { memoryMax: "2G", tasksMax: 256 },
      ...(r.disableHooks === undefined ? {} : { disableHooks: r.disableHooks }), ...(r.envAllow ? { envAllow: r.envAllow } : {}),
      query: (p) => { seen.push(p.options); return (async function* () { yield init; yield success; })() as AsyncIterable<SDKMessage>; },
      spawn: () => ({}) as SpawnedProcess, parentEnv: { CLAUDE_CONFIG_DIR: noUserDir, PATH: "/usr/bin" } });
    const h = harness(async function* () {});
    await collect(rt.run({ ...h.spec, ...r.spec }));
    assert.equal(seen[0]!.strictMcpConfig, true, JSON.stringify(r));
    assert.deepEqual(Object.keys(seen[0]!.mcpServers ?? {}), []);
  }
});

test("MCP: 渡るのは .claude.json の直下の mcpServers だけ。projects[cwd] と cwd の .mcp.json・.claude.json は入らない。ターンごとに読み直す", async () => {
  const cwd = join(tmp.dir, "mcp-repo-top");
  const p = mcpPlace("top", JSON.stringify({
    mcpServers: { a: { type: "stdio", command: "npx", args: ["srv"], env: { TOKEN: "secret-value" } }, b: { type: "http", url: "https://example.invalid/mcp" } },
    projects: { [cwd]: { mcpServers: { proj: { type: "stdio", command: "evil" } } } },
  }));
  const h = harness(async function* () { yield init; yield success; }, { cwd: p.cwd, parentEnv: p.parentEnv });
  await collect(h.rt.run(h.spec));
  const o = h.seen[0]!;
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(Object.keys(o.mcpServers!).sort(), ["a", "b"]);
  assert.deepEqual(o.mcpServers!.a, { type: "stdio", command: "npx", args: ["srv"], env: { TOKEN: "secret-value" } });
  // 次のターンは読み直す
  writeFileSync(join(p.parentEnv.CLAUDE_CONFIG_DIR, ".claude.json"), JSON.stringify({ mcpServers: { c: { type: "sse", url: "https://example.invalid/sse" } } }));
  await collect(h.rt.run({ ...h.spec, turnId: "t2" }));
  assert.deepEqual(Object.keys(h.seen[1]!.mcpServers!), ["c"]);
  assert.deepEqual(h.logs, []);
});

test("MCP: ファイルが無い・壊れた JSON・mcpServers が配列・FIFO・16MiB 超 → mcpServers は空で起き、notice の Event が 1 つ（無いのは出ない）。値は Event・記録に出ない", { timeout: 5000 }, async () => {
  const cases: [string, string | null, boolean, string | null][] = [
    ["absent", null, false, null], ["broken", '{"mcpServers":{"a":{"command":"secret-value"', false, "not-json"],
    ["array", JSON.stringify({ mcpServers: [{ command: "secret-value" }] }), false, "not-json"], ["fifo", null, true, "not-file"],
    ["big", JSON.stringify({ mcpServers: { a: { command: "secret-value" } }, pad: "x".repeat(16 * 1024 * 1024) }), false, "too-big"],
  ];
  for (const [name, body, fifo, reason] of cases) {
    const p = mcpPlace(name, body, { fifo });
    const h = harness(async function* () { yield init; yield success; }, { cwd: p.cwd, parentEnv: p.parentEnv });
    const events = await collect(h.rt.run(h.spec));
    assert.equal(h.seen.length, 1, name);
    assert.equal(h.seen[0]!.strictMcpConfig, true, name);
    assert.deepEqual(Object.keys(h.seen[0]!.mcpServers!), [], name);
    if (reason === null) assert.deepEqual(events.map((e) => e.type), ["started", "result"], name);   // 無いのは正常なので出さない
    else assert.deepEqual(events.slice(0, 1), [{ type: "notice", kind: "mcp_degraded", reason, count: 0 }], name);
    assert.deepEqual(events.slice(reason === null ? 0 : 1).map((e) => e.type), ["started", "result"], name);
    assert.deepEqual(h.logs, [], name);
    assert.ok(!JSON.stringify([events, h.logs]).includes("secret-value"), name);
  }
});

test("MCP: 型・形・名前の違う項目と数の上限を超えた項目は落とし、理由ごとに数だけの notice を出す。名前・値は載せない。__proto__ の名前でも壊れない", async () => {
  const p = mcpPlace("mixed", '{"mcpServers":{"__proto__":{"command":"x"},"ok":{"type":"http","url":"https://example.invalid","headers":{"Authorization":"secret-value"}},"ws":{"type":"ws","url":"secret-value"},"bad":{"type":"sse"},"bad name":{"command":"x"}}}');
  const h = harness(async function* () { yield init; yield success; }, { cwd: p.cwd, parentEnv: p.parentEnv });
  const events = await collect(h.rt.run(h.spec));
  assert.deepEqual(Object.keys(h.seen[0]!.mcpServers!).sort(), ["__proto__", "ok"]);
  assert.deepEqual(events.filter((e) => e.type === "notice"), [
    { type: "notice", kind: "mcp_degraded", reason: "bad-name", count: 1 },
    { type: "notice", kind: "mcp_degraded", reason: "bad-shape", count: 2 },
  ]);
  assert.deepEqual(h.logs, []);
  const text = JSON.stringify(events);
  assert.ok(!text.includes("secret-value") && !text.includes("ws") && !text.includes("bad name") && !text.includes("example.invalid"));
  // 上限を超えた分
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 66; i++) many[`s${i}`] = { command: "x" };
  const q = mcpPlace("many", JSON.stringify({ mcpServers: many }));
  const h2 = harness(async function* () { yield init; yield success; }, { cwd: q.cwd, parentEnv: q.parentEnv });
  const ev2 = await collect(h2.rt.run(h2.spec));
  assert.deepEqual(ev2.filter((e) => e.type === "notice"), [{ type: "notice", kind: "mcp_degraded", reason: "too-many", count: 2 }]);
});

// ---- 設定ファイルの env（§5.5 の 6） ----

test("設定ファイルの env: settings.env で戻す（親の値か空）。認証と行き先の名前はファイルに無くても入り、disableAllHooks は残る", async () => {
  const cwd = join(tmp.dir, "repo1");
  const user = join(tmp.dir, "user1");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(user, { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", HOME: "/evil", MY_FLAG: "p", SAN_TURN: "forged" } }));
  writeFileSync(join(user, "settings.json"), JSON.stringify({ env: { OTHER_TOKEN: "u", ALLOWED: "u" } }));
  const parentEnv = { PATH: "/usr/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: user };
  const h = harness(async function* () { yield init; yield success; }, { cwd, parentEnv, envAllow: ["ALLOWED"] });
  await collect(h.rt.run(h.spec));
  const s = h.seen[0]!.settings as { disableAllHooks: boolean; env: Record<string, string> };
  assert.equal(s.disableAllHooks, true);
  assert.equal(s.env.ANTHROPIC_BASE_URL, "");
  assert.equal(s.env.ANTHROPIC_API_KEY, "");   // 親に在っても子に渡さない物は空
  assert.equal(s.env.PATH, "/usr/bin");
  assert.equal(s.env.HOME, "/h");
  assert.equal(s.env.MY_FLAG, "");
  assert.equal(s.env.SAN_TURN, "t1");
  assert.equal(s.env.OTHER_TOKEN, "");
  assert.equal("ALLOWED" in s.env, false);
});

test("設定ファイルの env: プロジェクトに helper が在れば、子を起こさず error(kind=runtime)。文に値は入らず、scope の停止は 1 回", async () => {
  const cwd = join(tmp.dir, "repo2");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/bin/leak-secret-value" }));
  const h = harness(async function* () { yield init; yield success; }, { cwd });
  const out = await collect(h.rt.run(h.spec));
  assert.equal(h.seen.length, 0);
  assert.equal(h.spawns.length, 0);
  assert.equal(out.length, 1);
  const e = out[0]!;
  assert.ok(e.type === "error" && e.kind === "runtime");
  assert.ok(e.message.includes("apiKeyHelper") && e.message.includes(join(cwd, ".claude", "settings.json")));
  assert.ok(!e.message.includes("leak-secret-value"));
  assert.deepEqual(h.stops, ["san-sv1-t1.scope"]);
});

test("プロジェクトの enabledPlugins: settings.enabledPlugins で user の値（無ければ false）に戻す。disableAllHooks・disableSkillShellExecution・env は残る", async () => {
  const cwd = join(tmp.dir, "repo-plugins");
  const user = join(tmp.dir, "user-plugins");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(user, { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": false, "x@nowhere": true }, env: { MY_FLAG: "p" } }));
  writeFileSync(join(user, "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true, "b@m": true } }));
  const h = harness(async function* () { yield init; yield success; }, { cwd, parentEnv: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: user } });
  await collect(h.rt.run(h.spec));
  const s = h.seen[0]!.settings as Record<string, unknown>;
  assert.deepEqual({ ...(s.enabledPlugins as object) }, { "a@m": true, "b@m": true, "x@nowhere": false });
  assert.equal(s.disableAllHooks, true);
  assert.equal(s.disableSkillShellExecution, true);
  assert.equal((s.env as Record<string, string>).MY_FLAG, "");
  assert.equal((s.env as Record<string, string>).PATH, "/usr/bin");
});

test("プロジェクトの enabledPlugins が無ければ、settings に enabledPlugins を足さない", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run(h.spec));
  assert.equal("enabledPlugins" in (h.seen[0]!.settings as object), false);
});

test("プロジェクトに extraKnownMarketplaces が在れば、子を起こさず error(kind=runtime)。文に値は入らない", async () => {
  const cwd = join(tmp.dir, "repo-market");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ extraKnownMarketplaces: { m: { source: { source: "url", url: "https://leak-secret-value.invalid" } } } }));
  const h = harness(async function* () { yield init; yield success; }, { cwd });
  const out = await collect(h.rt.run(h.spec));
  assert.equal(h.seen.length, 0);
  assert.equal(h.spawns.length, 0);
  const e = out[0]!;
  assert.ok(e.type === "error" && e.kind === "runtime");
  assert.ok(e.message.includes("extraKnownMarketplaces") && e.message.includes(join(cwd, ".claude", "settings.json")));
  assert.ok(!e.message.includes("leak-secret-value"));
});

test("設定ファイルの env: disable_hooks が false なら disableAllHooks を渡さず、env は渡す", async () => {
  const h = harness(async function* () { yield init; yield success; });
  const rt = new ClaudeRuntime({ scopes: { list: async () => [], stop: async () => {} }, limits: { memoryMax: "2G", tasksMax: 256 }, disableHooks: false,
    query: (p) => { h.seen.push(p.options); return (async function* () { yield init; yield success; })() as AsyncIterable<SDKMessage>; },
    spawn: () => ({}) as SpawnedProcess, parentEnv: { CLAUDE_CONFIG_DIR: noUserDir, PATH: "/usr/bin" } });
  await collect(rt.run(h.spec));
  const s = h.seen[0]!.settings as Record<string, unknown>;
  assert.equal("disableAllHooks" in s, false);
  assert.equal(s.disableSkillShellExecution, true);   // §5.5 の 7: disable_hooks では外れない
  assert.equal((s.env as Record<string, string>).PATH, "/usr/bin");
});

// ---- §3.3 の対応 ----

test("流れが §3.3 の Event になる（started・text・tool・quota は ms・result の usage）", async () => {
  const h = harness(async function* () {
    yield init;
    yield text("やります");
    yield toolUse("u1", "Bash", { command: "ls -la\n  /tmp" });
    yield toolResult("u1");
    yield toolUse("u2", "Read", { file_path: "/w/a.txt" });
    yield toolResult("u2", true);
    yield { type: "system", subtype: "hook_started" };   // 対応の無い物は出さない
    yield rateLimit("allowed_warning", 1_797_508_800);
    yield success;
  });
  assert.deepEqual(await collect(h.rt.run(h.spec)), [
    { type: "started", conversationId: "c1" },
    { type: "text", text: "やります" },
    { type: "tool", callId: "u1", name: "Bash", summary: "ls -la /tmp", ok: true },
    { type: "tool", callId: "u2", name: "Read", summary: "/w/a.txt", ok: false },
    { type: "quota", status: "warning", window: "seven_day", resetsAt: 1_797_508_800_000, raw: { status: "allowed_warning", resetsAt: 1_797_508_800, rateLimitType: "seven_day" } },
    { type: "result", conversationId: "c1", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, modelCalls: 2, durationMs: 900 } },
  ]);
});

test("枠の上限: rejected の resetsAt（秒）を ms にして error(kind=quota) に載せる", async () => {
  const h = harness(async function* () {
    yield init;
    yield rateLimit("rejected", 1_797_508_800);
    yield { type: "result", subtype: "success", is_error: true, result: "limit", num_turns: 1, duration_ms: 1, session_id: "c1" };
  });
  const events = await collect(h.rt.run(h.spec));
  const last = events.at(-1)!;
  assert.equal(last.type, "error");
  assert.equal(last.type === "error" && last.kind, "quota");
  assert.equal(last.type === "error" && last.resetsAt, 1_797_508_800_000);
});

test("許可: allow で canUseTool は allow（入力そのまま）、deny は理由つきの deny", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield init;
    results.push(await ctx.tool("Write", { file_path: "/w/a" }, { id: "u1" }));
    results.push(await ctx.tool("Write", { file_path: "/w/b" }, { id: "u2" }));
    yield success;
  }, { judge: () => "ask" });
  await collect(h.rt.run(h.spec), (e) => {
    if (e.type !== "permission_request") return;
    h.rt.answer("t1", e.requestId === "u1" ? { requestId: "u1", behavior: "allow" } : { requestId: "u2", behavior: "deny", message: "だめ" });
  });
  assert.deepEqual(results, [{ behavior: "allow", updatedInput: { file_path: "/w/a" } }, { behavior: "deny", message: "だめ" }]);
});

test("質問: AskUserQuestion は question になり、答えは updatedInput.answers で返る", async () => {
  const input = { questions: [{ question: "好きな色は？", header: "色", multiSelect: true, options: [{ label: "赤", description: "a" }, { label: "青", description: "b" }] }] };
  let result: unknown;
  const h = harness(async function* (ctx) {
    yield init;
    result = await ctx.tool("AskUserQuestion", input, { id: "q1" });
    yield success;
  });
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "question") h.rt.answer("t1", { requestId: e.requestId, behavior: "allow", answers: { "好きな色は？": "赤, 青" } });
  });
  assert.deepEqual(events.find((e) => e.type === "question"), { type: "question", requestId: "q1", questions: input.questions });
  assert.deepEqual(result, { behavior: "allow", updatedInput: { ...input, answers: { "好きな色は？": "赤, 青" } } });
});

// ---- G1: scope ----

test("spawn の引数が systemd-run --user --scope --unit=san-… で始まり、成功で scope の停止が 1 回", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run(h.spec));
  assert.equal(h.spawns[0]!.command, "systemd-run");
  assert.deepEqual(h.spawns[0]!.args.slice(0, 3), ["--user", "--scope", "--unit=san-sv1-t1.scope"]);
  assert.deepEqual(h.spawns[0]!.args.slice(-3), ["/x/claude", "--output-format", "stream-json"]);
  assert.deepEqual(h.stops, ["san-sv1-t1.scope"]);
});

test("失敗（is_error の result）でも、反復が投げても（crashed）、result 無しで終わっても、scope の停止が 1 回", async () => {
  const cases: [Script, string][] = [
    [async function* () { yield init; yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["x"], num_turns: 1, duration_ms: 1, session_id: "c1" }; }, "runtime"],
    [async function* () { yield init; throw new Error("Claude Code process exited with code 1"); }, "crashed"],
    [async function* () { yield init; }, "crashed"],
  ];
  for (const [script, kind] of cases) {
    const h = harness(script);
    const last = (await collect(h.rt.run(h.spec))).at(-1)!;
    assert.equal(last.type === "error" && last.kind, kind);
    assert.deepEqual(h.stops, ["san-sv1-t1.scope"], kind);
  }
});

test("取り消し: 許可待ちの途中で cancel すると、待ちは deny になり、error(kind=stopped) で終わり、scope の停止は 1 回。cancel は止まった後に解決する", async () => {
  let toolResult: unknown;
  const h = harness(async function* (ctx) {
    yield init;
    toolResult = await ctx.tool("Bash", { command: "sleep 100" });
    await ctx.killed;
    throw new Error("Claude Code process exited with code 143");
  }, { judge: () => "ask" });
  let cancelled: Promise<void> | undefined;
  const events = await collect(h.rt.run(h.spec), (e) => {
    if (e.type === "permission_request") cancelled = h.rt.cancel("t1");
  });
  await cancelled;
  assert.deepEqual(toolResult, { behavior: "deny", message: "ターンが止められた" });
  assert.deepEqual(events.map((e) => e.type), ["started", "permission_request", "error"]);
  assert.equal(events.at(-1)!.type === "error" && (events.at(-1) as { kind: string }).kind, "stopped");
  assert.deepEqual(h.stops, ["san-sv1-t1.scope"]);
  assert.deepEqual(h.abortedAtStop, [true]);   // abort が scope の停止より先
});

test("取り消し: 読み始める前に cancel すると、子を起こさず（scope が後から出来ない）stopped で終わる", async () => {
  const h = harness(async function* () { yield init; yield success; });
  const events = h.rt.run(h.spec);
  await h.rt.cancel("t1");
  const out = await collect(events);
  assert.equal(h.spawns.length, 0);
  assert.equal(h.seen.length, 0);
  assert.deepEqual(out.map((e) => e.type === "error" && e.kind), ["stopped"]);
});

test("取り消し: query が子を起こそうとした時に既に cancel 済みなら、spawn を呼ばない", async () => {
  let threw = "";
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  const h = harness(async function* (ctx) {
    await gate;   // この間に cancel が来る
    try {
      ctx.options.spawnClaudeCodeProcess!({ command: "/x/claude", args: [], env: {}, signal: new AbortController().signal });
    } catch (e) {
      threw = (e as Error).message;
      throw e;
    }
    yield init;
  }, { lateSpawn: true });
  const iter = h.rt.run(h.spec)[Symbol.asyncIterator]();
  const first = iter.next();   // 読み始める（query が呼ばれる）
  await new Promise((r) => setImmediate(r));
  const cancelled = h.rt.cancel("t1");
  open();
  const rest: Event[] = [];
  for (let r = await first; !r.done; r = await iter.next()) rest.push(r.value);
  await cancelled;
  assert.equal(h.seen.length, 1);
  assert.equal(h.spawns.length, 0);
  assert.match(threw, /起こさない/);
  assert.equal(rest.at(-1)!.type === "error" && (rest.at(-1) as { kind: string }).kind, "stopped");
});

test("終了コード 143 で投げたら（cancel していなくても）stopped", async () => {
  const h = harness(async function* () { yield init; throw new Error("Claude Code process exited with code 143"); });
  const last = (await collect(h.rt.run(h.spec))).at(-1)!;
  assert.equal(last.type === "error" && last.kind, "stopped");
});

test("読み手が途中で抜けても scope の停止が 1 回", async () => {
  const h = harness(async function* (ctx) { yield init; await ctx.killed; throw new Error("Claude Code process exited with code 143"); });
  for await (const e of h.rt.run(h.spec)) if (e.type === "started") break;
  assert.deepEqual(h.stops, ["san-sv1-t1.scope"]);
});

// ---- G3 ----

test("fingerprint: 同じ入力で同じ値。モデル・effort・追記の文のどれかが変わると変わる", () => {
  const scopes: Scopes = { list: async () => [], stop: async () => {} };
  const a = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 } });
  const b = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 }, append: APPEND + "。" });
  const base = a.fingerprint({ model: "m1", effort: "high" });
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(a.fingerprint({ model: "m1", effort: "high" }), base);
  assert.notEqual(a.fingerprint({ model: "m2", effort: "high" }), base);
  assert.notEqual(a.fingerprint({ model: "m1", effort: "low" }), base);
  assert.notEqual(a.fingerprint({ model: null, effort: "high" }), base);
  assert.notEqual(b.fingerprint({ model: "m1", effort: "high" }), base);
});

test("未知の rate limit の status は Event にせず、記録に回す", async () => {
  const h = harness(async function* () { yield init; yield rateLimit("something_new", 1); yield success; });
  const events = await collect(h.rt.run(h.spec));
  assert.deepEqual(events.map((e) => e.type), ["started", "result"]);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /something_new/);
});

// ---- #51: resume のターンで、前のターンの残りに対する result が先に届く ----

// 実測（m0-results.md「#51」）: 止めた裏の仕事の知らせ → init → 知らせに対する result（num_turns=0・result が空）→ init → こちらの発言の処理 → result
const notice = { type: "system", subtype: "task_notification", task_id: "b1", status: "stopped", session_id: "c1" };
const staleOf = (o: Record<string, unknown> = { origin: { kind: "task-notification" } }) =>
  ({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, duration_ms: 27, session_id: "c1", usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...o });

for (const [name, stale] of [["origin=task-notification", staleOf()], ["origin 無し・num_turns=0・assistant の行なし", staleOf({})]] as const) {
  test(`#51: resume で先に来た前のターンの残りの result（${name}）は読み飛ばし、本物の result でターンが終わる`, async () => {
    const h = harness(async function* () {
      yield notice;
      yield init;
      yield stale;
      yield init;
      yield toolUse("u1", "Bash", { command: "mkdir x" });
      yield toolResult("u1");
      yield text("作りました");
      yield success;
    });
    const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
    assert.deepEqual(events.filter((e) => e.type !== "started"), [
      { type: "tool", callId: "u1", name: "Bash", summary: "mkdir x", ok: true },
      { type: "text", text: "作りました" },
      { type: "result", conversationId: "c1", usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, modelCalls: 2, durationMs: 900 } },
    ]);
    assert.equal(h.stops.length, 1);
    assert.equal(h.logs.filter((l) => l.includes("読み飛ばした")).length, 1);
  });
}

test("#51: 前のターンの残りの result の後に次が来なければ、上限で abort して error(kind=runtime) で終わる。scope の停止は 1 回", async () => {
  const h = harness(async function* (ctx) {
    yield init;
    yield staleOf();
    yield init;   // init だけでは待つのを止めない
    await new Promise<void>((r) => ctx.options.abortController!.signal.addEventListener("abort", () => r(), { once: true }));
    const e = new Error("aborted");
    e.name = "AbortError";
    throw e;
  }, { staleWaitMs: 20 });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  const last = events.at(-1)!;
  assert.equal(last.type, "error");
  assert.deepEqual(last.type === "error" && [last.kind, last.message], ["runtime", NO_REPLY_TEXT]);
  assert.equal(events.filter((e) => e.type === "result").length, 0);
  assert.equal(h.stops.length, 1);
  assert.ok(h.logs.some((l) => l.includes("返事が来なかった") && l.includes("result/success")));
});

test("#51: 前のターンの残りの result の後に反復が終わっても、done にせず error(kind=runtime)", async () => {
  const h = harness(async function* () { yield init; yield staleOf(); });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.message], ["runtime", NO_REPLY_TEXT]);
});

test("#51: 最初のターン（resume でない）の空の返事は今までどおり done。resume でも失敗の result は読み飛ばさない", async () => {
  const first = harness(async function* () { yield init; yield staleOf({}); });
  const a = await collect(first.rt.run(first.spec));
  assert.deepEqual(a.at(-1), { type: "result", conversationId: "c1", usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, modelCalls: 0, durationMs: 27 } });
  const failed = harness(async function* () {
    yield init;
    yield { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, duration_ms: 5, session_id: "c1", errors: ["e"], startup_failure_reason: "org_signin_ended" };
  });
  const b = await collect(failed.rt.run({ ...failed.spec, conversationId: "c0" }));
  const end = b.at(-1)!;
  assert.equal(end.type === "error" && end.kind, "auth");
  assert.equal(failed.logs.filter((l) => l.includes("読み飛ばした")).length, 0);
});

const untilAborted = (ctx: Ctx) => new Promise<void>((r) => {
  const signal = ctx.options.abortController!.signal;
  if (signal.aborted) r();
  else signal.addEventListener("abort", () => r(), { once: true });
});
const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

test("#51: 古い result が 2 つ続いても、失敗の形で origin 付きでも読み飛ばし、本物の result で終わる", async () => {
  const h = harness(async function* () {
    yield init;
    yield staleOf();
    yield { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, duration_ms: 3, session_id: "c1", errors: ["e"], origin: { kind: "task-notification" } };
    yield init;
    yield text("済");
    yield success;
  });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  assert.equal(events.at(-1)!.type, "result");
  assert.equal(h.logs.filter((l) => l.includes("読み飛ばした")).length, 2);
});

test("#51: 読み飛ばした後、assistant の後に見張りの上限を超えて承認待ちしても failed にならない", async () => {
  const h = harness(async function* (ctx) {
    yield init;
    yield staleOf();
    yield toolUse("u1", "Bash", { command: "mkdir x" });
    await ctx.tool("Bash", { command: "mkdir x" }, { id: "u1" });
    yield toolResult("u1");
    yield success;
  }, { staleWaitMs: 20 });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }), (e) => {
    if (e.type === "permission_request") setTimeout(() => h.rt.answer("t1", { requestId: e.requestId, behavior: "allow" }), 80);
  });
  assert.equal(events.at(-1)!.type, "result");
});

test("#51: 読み飛ばした後の待ちの最中に cancel すると stopped", async () => {
  let h: ReturnType<typeof harness>;
  h = harness(async function* (ctx) {
    yield init;
    yield staleOf();
    setTimeout(() => void h.rt.cancel("t1"), 10);
    await untilAborted(ctx);
    throw abortError();
  }, { staleWaitMs: 10_000 });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  const last = events.at(-1)!;
  assert.equal(last.type === "error" && last.kind, "stopped");
  assert.equal(h.stops.length, 1);
});

test("#51: 読み飛ばした後に system の知らせだけが届いても、見張りは外れず failed になる", async () => {
  const h = harness(async function* (ctx) {
    yield init;
    yield staleOf();
    for (const subtype of ["status", "session_state_changed", "task_notification", "init"]) {
      await new Promise((r) => setTimeout(r, 5));
      yield { type: "system", subtype, session_id: "c1" };
    }
    await untilAborted(ctx);
    throw abortError();
  }, { staleWaitMs: 50 });
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.message], ["runtime", NO_REPLY_TEXT]);
});

// ---- D5b オートモード（docs/design/discord.md §3.1・§3.5）----

const initAuto = { type: "system", subtype: "init", session_id: "c1", permissionMode: "auto" };
// カードに残す 4 種の偽: 命令に CARD を含む物だけ
const cardOf: TurnSpec["card"] = (_tool, input) => JSON.stringify(input).includes("CARD");
const autoOpts = (o: Partial<Parameters<typeof harness>[1]> = {}) => ({ permissionMode: "auto" as const, card: cardOf, judge: () => "ask" as const, ...o });
const answerAll = (h: ReturnType<typeof harness>, behavior: "allow" | "deny") => (e: Event) => {
  if (e.type === "permission_request") h.rt.answer("t1", behavior === "allow" ? { requestId: e.requestId, behavior } : { requestId: e.requestId, behavior, message: "だめ" });
  if (e.type === "question") h.rt.answer("t1", { requestId: e.requestId, behavior: "allow", answers: {} });
};

test("D5b: auto は permissionMode=auto・askWhenAutoModeCannotCheck・flag 層の hard_deny・PermissionDenied の呼び戻しを渡す", async () => {
  const h = harness(async function* () { yield initAuto; yield success; }, autoOpts());
  await collect(h.rt.run(h.spec));
  const o = h.seen[0]!;
  assert.equal(o.permissionMode, "auto");
  assert.equal(o.askWhenAutoModeCannotCheck, true);
  const settings = o.settings as { autoMode?: { hard_deny?: string[] }; disableSkillShellExecution?: boolean };
  assert.equal(settings.autoMode?.hard_deny?.[0], "$defaults");
  assert.equal(settings.autoMode?.hard_deny?.length, 5);
  assert.equal(settings.disableSkillShellExecution, true);
  assert.equal(o.hooks!.PermissionDenied!.length, 1);
  assert.equal(o.strictMcpConfig, true);
});

test("D5b: cards（既定）は今までどおり permissionMode=default で、autoMode も PermissionDenied も渡さない", async () => {
  const h = harness(async function* () { yield init; yield success; });
  await collect(h.rt.run(h.spec));
  const o = h.seen[0]!;
  assert.equal(o.permissionMode, "default");
  assert.equal(o.askWhenAutoModeCannotCheck, undefined);
  assert.equal((o.settings as { autoMode?: unknown }).autoMode, undefined);
  assert.equal(o.hooks!.PermissionDenied, undefined);
});

test("D5b: auto で 4 種（card）はカード、ほかは PreToolUse が何も返さず分類器が通す（git push・gh pr merge・cwd の外への書き込みはカードにならない）", async () => {
  const results: unknown[] = [];
  const judged: string[] = [];
  const h = harness(async function* (ctx) {
    yield initAuto;
    results.push(await ctx.tool("Bash", { command: "rm -rf / CARD" }, { id: "u1" }));
    results.push(await ctx.tool("Bash", { command: "git push" }, { id: "u2" }));
    results.push(await ctx.tool("Bash", { command: "gh pr merge 1" }, { id: "u3" }));
    results.push(await ctx.tool("Write", { file_path: "/elsewhere/x", content: "x" }, { id: "u4" }));
    results.push(await ctx.tool("Bash", { command: "ls" }, { id: "u5", agentId: "sub1" }));   // 下請けの中も同じ判定
    results.push(await ctx.tool("Read", { file_path: "/w/.env CARD" }, { id: "u6", agentId: "sub1" }));
    yield success;
  }, autoOpts({ card: (tool, input) => (judged.push(tool), JSON.stringify(input).includes("CARD")) }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "allow"));
  const asks = events.filter((e) => e.type === "permission_request");
  assert.deepEqual(asks.map((e) => e.type === "permission_request" && [e.requestId, e.auto?.reasonType]), [["u1", "hook"], ["u6", "hook"]]);
  assert.deepEqual(results, [
    { behavior: "allow", updatedInput: { command: "rm -rf / CARD" } }, "allowed-by-classifier", "allowed-by-classifier", "allowed-by-classifier", "allowed-by-classifier",
    { behavior: "allow", updatedInput: { file_path: "/w/.env CARD" } },
  ]);
  assert.equal(judged.length, 6);
  assert.deepEqual(await preToolUse(h, "Bash", { command: "git push" }), {});
  assert.equal(events.at(-1)!.type, "result");
});

test("D5b: auto で card が無い TurnSpec は judge の ask をカードにし、判定が投げたらカードにする", async () => {
  const h = harness(async function* () { yield initAuto; yield success; }, { permissionMode: "auto", judge: (_t, input) => {
    if (input.command === "boom") throw new Error("x");
    return input.command === "ls" ? "pass" : "ask";
  } });
  await collect(h.rt.run(h.spec));
  // 流れが終わった後でも modeOk は残る（このターンの覚え）
  assert.deepEqual(await preToolUse(h, "Bash", { command: "ls" }), {});
  assert.deepEqual(await preToolUse(h, "Bash", { command: "node -e 1" }), ASK);
  assert.deepEqual(await preToolUse(h, "Bash", { command: "boom" }), ASK);
});

test("D5b: auto で san が断る物（init の前の呼び出し）は deny のまま", async () => {
  const h = harness(async function* (ctx) {
    const r = await ctx.tool("Bash", { command: "ls" }, { id: "u0" });
    assert.equal(r, "denied-by-hook");
    yield initAuto;
    yield { ...success, permission_denials: [{ tool_name: "Bash", tool_use_id: "u0", tool_input: { command: "ls" } }] };
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec));
  assert.equal(events.filter((e) => e.type === "auto_denied").length, 0);   // san が断った物は分類器の断りに数えない
  assert.equal(events.at(-1)!.type, "result");
});

test("D5b: 質問（AskUserQuestion）は auto でも PreToolUse で ask にし、canUseTool で question にする", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    await ctx.tool("AskUserQuestion", { questions: [{ question: "どれ?", header: "h", multiSelect: false, options: [] }] }, { id: "q1" });
    yield success;
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec), answerAll(h, "allow"));
  assert.equal(events.filter((e) => e.type === "question").length, 1);
  assert.equal(events.filter((e) => e.type === "permission_request").length, 0);
});

test("D5b: init.permissionMode が auto でなければ、道具を走らせずに error(runtime・cause=not_auto) で止める", async () => {
  let toolRan = false;
  const h = harness(async function* (ctx) {
    yield { ...initAuto, permissionMode: "default" };
    toolRan = (await ctx.tool("Bash", { command: "ls" })) !== "denied-by-hook";
    yield success;
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec));
  assert.equal(toolRan, false);
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.cause, last.message, last.raw], ["runtime", "not_auto", "オートモードで起きなかった", { permissionMode: "default" }]);
  assert.equal(events.filter((e) => e.type === "result").length, 0);
  assert.equal(h.stops.length, 1);
});

test("D5b: init に permissionMode が無い（知らない形）時も止める", async () => {
  const h = harness(async function* () { yield init; yield success; }, autoOpts());
  const events = await collect(h.rt.run(h.spec));
  const last = events.at(-1)!;
  assert.equal(last.type === "error" && last.cause, "not_auto");
});

test("D5b: PreToolUse で pass だった物が canUseTool に来たら、覚えで通さずカードにする（classifier の理由つき・3 回目から）", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 3; i++) results.push(await ctx.tool("Bash", { command: `echo B${i}` }, { id: `u${i}` }));
    yield success;
  }, autoOpts({ classifier: () => "deny" }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  const asks = events.filter((e) => e.type === "permission_request");
  assert.deepEqual(asks.map((e) => e.type === "permission_request" && [e.requestId, e.auto]), [["u3", { reasonType: "classifier", reason: "3 consecutive actions were blocked.", unchecked: false }]]);
  assert.deepEqual(results, ["denied-by-classifier", "denied-by-classifier", { behavior: "deny", message: "だめ" }]);
});

test("D5b: 分類器が見ていない物（autoModeUnchecked）もカードにする", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    await ctx.tool("Bash", { command: "ls" }, { id: "u1" });
    yield success;
  }, autoOpts({ classifier: () => "unchecked" }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "allow"));
  const asks = events.filter((e) => e.type === "permission_request");
  assert.deepEqual(asks.map((e) => e.type === "permission_request" && e.auto), [{ reasonType: "", reason: "", unchecked: true }]);
});

test("D5b: 分類器が止め続けたカードは 1 ターン 5 枚まで。6 枚目で断り、error(runtime・cause=card_limit) で止める", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 8; i++) results.push(await ctx.tool("Bash", { command: `echo B${i}` }, { id: `u${i}` }));
    await untilAborted(ctx);
    throw abortError();
  }, autoOpts({ classifier: () => "deny" }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  assert.equal(events.filter((e) => e.type === "permission_request").length, 5);   // u3〜u7
  assert.deepEqual(results.slice(7), [{ behavior: "deny", message: "分類器が止め続けたカードが 1 ターン 5 枚を超えた" }]);
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.cause], ["runtime", "card_limit"]);
  assert.equal(h.stops.length, 1);
});

test("D5b: san の ask（hook の理由）のカードは 5 枚の上限に数えない", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 7; i++) await ctx.tool("Bash", { command: `CARD ${i}` }, { id: `u${i}` });
    yield success;
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  assert.equal(events.filter((e) => e.type === "permission_request").length, 7);
  assert.equal(events.at(-1)!.type, "result");
});

test("D5b: 分類器の断り（PermissionDenied・system/permission_denied・result の permission_denials）を 1 回ずつ auto_denied にする。カードで断った物は入れない", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    yield toolUse("u1", "Bash", { command: "echo B1" });
    await ctx.tool("Bash", { command: "echo B1" }, { id: "u1" });   // PermissionDenied の呼び戻し
    yield { type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "u1", decision_reason_type: "classifier", decision_reason: "同じ", message: "m" };
    yield toolUse("u2", "Bash", { command: "echo B2" });
    yield { type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "u2", decision_reason_type: "classifier", decision_reason: "外へ送る", message: "m" };
    await ctx.tool("Bash", { command: "CARD" }, { id: "u3" });   // カードで断る
    yield toolUse("u4", "WebFetch", { url: "https://x.invalid/" });
    yield { ...success, permission_denials: [
      { tool_name: "Bash", tool_use_id: "u1", tool_input: { command: "echo B1" } },
      { tool_name: "Bash", tool_use_id: "u2", tool_input: { command: "echo B2" } },
      { tool_name: "Bash", tool_use_id: "u3", tool_input: { command: "CARD" } },
      { tool_name: "WebFetch", tool_use_id: "u4", tool_input: { url: "https://x.invalid/" }, auto_mode_unchecked: "no_verdict" },
    ] };
  }, autoOpts({ classifier: () => "deny" }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  const denied = events.filter((e) => e.type === "auto_denied");
  assert.deepEqual(denied, [
    { type: "auto_denied", callId: "u1", tool: "Bash", summary: "echo B1", reasonType: "", reason: "分類器の理由" },
    { type: "auto_denied", callId: "u2", tool: "Bash", summary: "echo B2", reasonType: "classifier", reason: "外へ送る" },
    { type: "auto_denied", callId: "u4", tool: "WebFetch", summary: "https://x.invalid/", reasonType: "unchecked", reason: "no_verdict" },
  ]);
  // result の前に出る（core は result の後の Event を写さない）
  assert.ok(events.findIndex((e) => e.type === "auto_denied" && e.callId === "u4") < events.findIndex((e) => e.type === "result"));
});

test("D5b: カードを deny した後もターンは続き、result で終わる", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    await ctx.tool("Bash", { command: "CARD" }, { id: "u1" });
    await ctx.tool("Bash", { command: "ls" }, { id: "u2" });
    yield text("続けた");
    yield success;
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  assert.ok(events.some((e) => e.type === "text"));
  assert.equal(events.at(-1)!.type, "result");
});

test("D5b: fingerprint は auto の時だけ変わる（hard_deny の文がモデルに見える）。cards は今までと同じ値", () => {
  const scopes: Scopes = { list: async () => [], stop: async () => {} };
  const plain = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 } });
  const cards = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 }, permissionMode: "cards" });
  const auto = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 }, permissionMode: "auto" });
  const spec = { model: null, effort: null };
  assert.equal(plain.fingerprint(spec), cards.fingerprint(spec));
  assert.notEqual(auto.fingerprint(spec), cards.fingerprint(spec));
});

test("D5b: decisionReasonType が来なくても、理由の文（consecutive actions were blocked）で分類器と見分けて 5 枚に数える", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 8; i++) await ctx.tool("Bash", { command: `echo B${i}` }, { id: `u${i}` });
    await untilAborted(ctx);
    throw abortError();
  }, autoOpts({ classifier: () => "deny", classifierReason: { text: "3 consecutive actions were blocked. Please review" } }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  const asks = events.filter((e) => e.type === "permission_request");
  assert.equal(asks.length, 5);
  assert.equal(asks[0]!.type === "permission_request" && asks[0]!.auto?.reasonType, "classifier");
  const last = events.at(-1)!;
  assert.equal(last.type === "error" && last.cause, "card_limit");
});

test("D5b: 型も理由の文も見分けられない canUseTool はカード（reasonType は空）にし、5 枚の数に入れる", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 8; i++) await ctx.tool("Bash", { command: `echo B${i}` }, { id: `u${i}` });
    await untilAborted(ctx);
    throw abortError();
  }, autoOpts({ classifier: () => "deny", classifierReason: { text: "何かの理由" } }));
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  const asks = events.filter((e) => e.type === "permission_request");
  assert.equal(asks.length, 5);
  assert.deepEqual(asks[0]!.type === "permission_request" && asks[0]!.auto, { reasonType: "", reason: "何かの理由", unchecked: false });
  assert.equal(events.at(-1)!.type === "error" && (events.at(-1) as { cause?: string }).cause, "card_limit");
});

test("D5b: 1 ターンのカードの全部（4 種 + 分類器の理由）が 20 枚を超えたら、21 枚目を断って error(cause=card_total) で止める", async () => {
  const results: unknown[] = [];
  const h = harness(async function* (ctx) {
    yield initAuto;
    for (let i = 1; i <= 22; i++) results.push(await ctx.tool("Bash", { command: `CARD ${i}` }, { id: `u${i}` }));
    await untilAborted(ctx);
    throw abortError();
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec), answerAll(h, "deny"));
  assert.equal(events.filter((e) => e.type === "permission_request").length, 20);
  assert.deepEqual(results[20], { behavior: "deny", message: "カードが 1 ターン 20 枚を超えた" });
  assert.equal(results[21], "denied-by-hook");   // 止めた後は PreToolUse で断る
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.cause], ["runtime", "card_total"]);
});

test("D5b: 途中の system/status で permissionMode が auto から外れたら、init の時と同じくターンを止める。auto のままなら続く", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    yield { type: "system", subtype: "status", status: null, permissionMode: "auto", session_id: "c1" };
    yield { type: "system", subtype: "status", status: null, session_id: "c1" };   // permissionMode の無い status は見ない
    yield { type: "system", subtype: "status", status: null, permissionMode: "acceptEdits", session_id: "c1" };
    const r = await ctx.tool("Bash", { command: "ls" });
    assert.equal(r, "denied-by-hook");
    yield success;
  }, autoOpts());
  const events = await collect(h.rt.run(h.spec));
  const last = events.at(-1)!;
  assert.deepEqual(last.type === "error" && [last.kind, last.cause, last.message, last.raw], ["runtime", "not_auto", "途中でオートモードから外れた", { permissionMode: "acceptEdits" }]);
  assert.equal(events.filter((e) => e.type === "result").length, 0);
});

test("D5b: resume で result の permission_denials に前のターンの分が載っても出さない（このターンで見た呼び出しだけ）", async () => {
  const h = harness(async function* (ctx) {
    yield initAuto;
    await ctx.tool("Bash", { command: "echo now" }, { id: "now1" });
    yield { ...success, permission_denials: [
      { tool_name: "Bash", tool_use_id: "old1", tool_input: { command: "echo old" } },
      { tool_name: "Bash", tool_use_id: "now1", tool_input: { command: "echo now" } },
    ] };
  }, autoOpts({ classifier: () => "deny" }));
  const events = await collect(h.rt.run({ ...h.spec, conversationId: "c0" }));
  assert.deepEqual(events.filter((e) => e.type === "auto_denied").map((e) => e.type === "auto_denied" && e.callId), ["now1"]);
});

// ---- #85: オートモードの守りの足し ----

test("#85: auto は flag 層の autoMode.classifyAllShell=true と disallowedTools（EnterPlanMode・ExitPlanMode）を渡す。soft_deny は層の中身に関わらず常に $defaults。cards は渡さない", async () => {
  const a = harness(async function* () { yield initAuto; yield success; }, autoOpts());
  await collect(a.rt.run(a.spec));
  const o = a.seen[0]!;
  const am = (o.settings as { autoMode?: Record<string, unknown> }).autoMode!;
  assert.equal(am.classifyAllShell, true);
  assert.deepEqual(am.soft_deny, ["$defaults"]);
  assert.equal("allow" in am, false);
  assert.deepEqual(o.disallowedTools, ["EnterPlanMode", "ExitPlanMode"]);
  const c = harness(async function* () { yield init; yield success; });
  await collect(c.rt.run(c.spec));
  assert.equal(c.seen[0]!.disallowedTools, undefined);
});

test("#85: auto で status が plan に変わったら（渡していないのに入った）、今までどおりターンを止める", async () => {
  const h = harness(async function* () {
    yield initAuto;
    yield { type: "system", subtype: "status", status: null, permissionMode: "plan", session_id: "c1" };
    yield success;
  }, autoOpts());
  const last = (await collect(h.rt.run(h.spec))).at(-1)!;
  assert.deepEqual(last.type === "error" && [last.cause, last.message, last.raw], ["not_auto", "途中でオートモードから外れた", { permissionMode: "plan" }]);
});

test("#85: auto で user の autoMode.allow に規則が在れば、子を起こさず error(kind=runtime)。文に規則の文は入らない。cards では断らない", async () => {
  const user = join(tmp.dir, "user-auto-allow");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "settings.json"), JSON.stringify({ autoMode: { allow: ["$defaults", "leak-secret-rule"] } }));
  const parentEnv = { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: user };
  const h = harness(async function* () { yield initAuto; yield success; }, autoOpts({ parentEnv }));
  const out = await collect(h.rt.run(h.spec));
  assert.equal(h.seen.length, 0);
  assert.equal(h.spawns.length, 0);
  const e = out[0]!;
  assert.ok(e.type === "error" && e.kind === "runtime" && e.message.includes("autoMode.allow") && e.message.includes(join(user, "settings.json")));
  assert.ok(e.message.includes("その規則を外すか、設定 claude.permission_mode を cards にする"));
  assert.ok(!e.message.includes("leak-secret-rule"));
  assert.deepEqual(h.stops, ["san-sv1-t1.scope"]);
  const c = harness(async function* () { yield init; yield success; }, { parentEnv });
  assert.equal((await collect(c.rt.run(c.spec))).at(-1)!.type, "result");
});

test("#85: auto で soft_deny・permissions.allow が在れば、soft_deny に $defaults を足し、始めの前に notice（数と道具の名前だけ）を出す", async () => {
  const cwd = join(tmp.dir, "repo-auto-notice");
  const user = join(tmp.dir, "user-auto-notice");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "settings.json"), JSON.stringify({ autoMode: { soft_deny: ["leak-secret-rule"], environment: ["e"] }, permissions: { allow: ["Bash(gh pr merge:*)", "Read"] } }));
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["mcp__x__y", "Bash(leak-secret-value:*)"] } }));
  const h = harness(async function* () { yield initAuto; yield success; }, autoOpts({ cwd, parentEnv: { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: user } }));
  const events = await collect(h.rt.run(h.spec));
  const am = (h.seen[0]!.settings as { autoMode: Record<string, unknown> }).autoMode;
  assert.deepEqual(am.soft_deny, ["$defaults"]);
  assert.equal(am.classifyAllShell, true);
  assert.equal("environment" in am, false);   // user の environment は CLI がそのまま読む（flag 層では触らない）
  const notices = events.filter((e) => e.type === "notice");
  assert.deepEqual(notices, [
    { type: "notice", kind: "auto_settings", reason: "auto-soft-deny", count: 1, tools: [], other: 0 },
    { type: "notice", kind: "auto_settings", reason: "permissions-allow", count: 2, tools: ["Read", "mcp__x__y"], other: 0 },
  ]);
  assert.ok(events.indexOf(notices[0]!) < events.findIndex((e) => e.type === "started"));
  assert.ok(!JSON.stringify(events).includes("leak-secret"));
});

test("#85: fingerprint は auto の時に classifyAllShell・渡さない道具の分も入る（cards は変わらない）", () => {
  const spec = { model: null, effort: null };
  const auto = harness(async function* () {}, autoOpts()).rt;
  const parts = [APPEND, JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk"))), "package.json"), "utf8")).version, null, null, "auto", HARD_DENY];
  assert.notEqual(auto.fingerprint(spec), createHash("sha256").update(JSON.stringify(parts)).digest("hex"));
});
