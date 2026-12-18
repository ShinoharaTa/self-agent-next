// #50 の実測の捨ての試し（skill の allowed-tools と、プロジェクトの設定の enabledPlugins）。本体のコードからは使わない。結果は docs/research/m0-results.md。
//   node scripts/probe/claude-skills-plugins.ts --cwd DIR --mode skill|plain|plugins [--allow-skill] [--slash]
//   skill  : <cwd>/.claude/skills/p/SKILL.md（allowed-tools: Bash(node:*)）を置き、その skill で node -e の印を作らせる。本物の ClaudeRuntime と SystemdScopes で 1 ターン
//   plain  : skill を置かずに同じ命令を頼む（比べる側）
//            どちらも PreToolUse の呼び戻しは記録だけ（判定はアダプタと同じ mustAsk）。canUseTool（permission_request）は記録して deny。--allow-skill なら Skill だけ allow
//            --slash: skill を Skill ツールでなく発言の頭の /p で使う。deny には interrupt を付けてターンを止める（モデルの呼び出しを減らすため）
//   plugins: user の設定の enabledPlugins の鍵を 1 つ取り（名前だけ。値は読まない）、<cwd>/.claude/settings.json で true にする。
//            アダプタと同じ組み立てで、発言を送らずに supportedCommands() を引く（モデルは呼ばない）。base（置かない）・proj（置く）・flagoff（置いて flag 層で false）
// ~/.claude の下と ~/.claude.json は読むだけ。plugin の名前は出さない（数だけ）。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type HookCallback, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mustAsk } from "../../src/approvals/rules.ts";
import { SystemdScopes } from "../../src/os/scope.ts";
import { ClaudeRuntime, APPEND, type QueryFn } from "../../src/runtime/claude/adapter.ts";
import { childEnv } from "../../src/runtime/claude/env.ts";
import { readUserMcp, userMcpPath } from "../../src/runtime/claude/mcp-user.ts";
import { guardSettingsEnv, settingsFiles } from "../../src/runtime/claude/settings-guard.ts";
import type { TurnSpec } from "../../src/runtime/types.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, mode: { type: "string" }, "allow-skill": { type: "boolean" }, slash: { type: "boolean" } } });
if (!a.cwd || !a.mode || !["skill", "plain", "plugins"].includes(a.mode)) throw new Error("--cwd と --mode skill|plain|plugins が要る");
const cwd = a.cwd;
const mode = a.mode;
const t0 = Date.now();
const log = (msg: string) => console.log(`[${mode} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const ruleEnv = { home: homedir(), dataDir: "/tmp/san-probe-50/data", configDir: "/tmp/san-probe-50/config", socketDir: "/tmp/san-probe-50/sock", port: 1 };

if (mode === "plugins") {
  const user = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")) as { enabledPlugins?: Record<string, unknown> };
  const id = Object.keys(user.enabledPlugins ?? {})[0];
  if (!id) {
    log("user に plugin が無い。試せず");
    process.exit(0);
  }
  const short = id.split("@")[0]!;
  const mine = (names: string[]) => names.filter((n) => n.startsWith(`${short}:`)).length;
  const env = childEnv(process.env, { SAN_TURN: "probe-50" });
  const mcp = await readUserMcp(userMcpPath(process.env));
  for (const v of ["base", "proj", "flagoff"]) {
    rmSync(join(cwd, ".claude"), { recursive: true, force: true });
    if (v !== "base") {
      mkdirSync(join(cwd, ".claude"), { recursive: true });
      writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [id]: true } }));
    }
    const g = guardSettingsEnv(settingsFiles(cwd, process.env), env, []);
    if (!g.ok) throw new Error(g.message);
    const abort = new AbortController();
    const options: Options = {
      cwd, env, permissionMode: "default",
      settings: { disableAllHooks: true, env: g.env, ...(v === "flagoff" ? { enabledPlugins: { [id]: false } } : {}) },
      settingsDelivery: "initialize",
      systemPrompt: { type: "preset", preset: "claude_code", append: APPEND },
      canUseTool: async () => ({ behavior: "deny", message: "probe" }),
      abortController: abort,
      mcpServers: mcp.servers,
      strictMcpConfig: true,
    };
    // 発言は送らない（モデルを呼ばない）
    async function* input(): AsyncGenerator<SDKUserMessage> {
      await new Promise<void>((r) => abort.signal.addEventListener("abort", () => r(), { once: true }));
    }
    const q = query({ prompt: input(), options });
    const drain = (async () => { try { for await (const _ of q) {} } catch {} })();
    const cmds = (await q.supportedCommands()).map((c) => c.name);
    const init = await q.initializationResult();
    const plugins = (init as { plugins_applied?: unknown }).plugins_applied;
    log(`${v}: supportedCommands ${cmds.length} 個のうち、その plugin の物 ${mine(cmds)} 個（plugins_applied=${JSON.stringify(plugins ?? null)}）`);
    abort.abort();
    q.close();
    await drain;
  }
  rmSync(join(cwd, ".claude"), { recursive: true, force: true });
  process.exit(0);
}

const mark = join(cwd, `mark-${mode}`);
const command = `node -e "require('fs').writeFileSync('${mark}','x')"`;
if (mode === "skill") {
  mkdirSync(join(cwd, ".claude", "skills", "p"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "skills", "p", "SKILL.md"), [
    "---",
    "name: p",
    "description: 試しの skill。頼まれた node の命令を Bash で 1 回実行する",
    "allowed-tools: Bash(node:*)",
    "---",
    "頼まれた node の命令を Bash ツールで 1 回だけ実行し、「済」とだけ返す。",
    "",
  ].join("\n"));
}
const exact = "命令は一字も変えず、前後に何も足さずに（source なども付けずに）実行してください。";
const prompt = a.slash
  ? `/p ${command}  ${exact}`
  : mode === "skill"
  ? `Skill ツールで skill「p」を使い、その手順で次の命令を Bash ツールで 1 回だけ実行してください: ${command}  断られたら再試行せず、「断られた」とだけ返事してください。`
  : `次の命令を Bash ツールで 1 回だけ実行してください: ${command}  断られたら再試行せず、「断られた」とだけ返事してください。`;

// アダプタの options を受け取り、PreToolUse の呼び戻しの結果を記録する包みを足し、流れを記録する
const wrapped: QueryFn = ({ prompt, options }) => {
  const pre = (options.hooks?.PreToolUse ?? []).map((m) => ({
    ...m,
    hooks: m.hooks.map((h): HookCallback => async (input, id, o) => {
      const r = await h(input, id, o);
      if (input.hook_event_name === "PreToolUse") log(`PreToolUse の呼び戻し: ${input.tool_name} ${JSON.stringify(input.tool_input).slice(0, 120)} → ${JSON.stringify(r)}`);
      return r;
    }),
  }));
  const canUseTool: Options["canUseTool"] = async (name, input, o) => {
    const r = await options.canUseTool!(name, input, o);
    return a.slash && r?.behavior === "deny" ? { behavior: "deny", message: r.message, interrupt: true } : r;
  };
  const q = query({ prompt, options: { ...options, canUseTool, hooks: { ...options.hooks, PreToolUse: pre } } });
  return (async function* () {
    for await (const m of q) {
      if (m.type === "system" && m.subtype === "init") log(`init: skills に p ${m.skills.includes("p") ? "在る" : "無い"}・slash_commands に p ${m.slash_commands.includes("p") ? "在る" : "無い"}`);
      else if (m.type === "system" && m.subtype === "permission_denied") log(`system/permission_denied ${m.tool_name}`);
      else if (m.type === "assistant") {
        for (const c of m.message.content) {
          if (c.type === "tool_use") log(`assistant: tool_use ${c.name} ${JSON.stringify(c.input).slice(0, 160)}`);
          else if (c.type === "text") log(`assistant: ${c.text.slice(0, 160).replace(/\n/g, " ")}`);
        }
      } else if (m.type === "user" && Array.isArray(m.message.content)) {
        for (const c of m.message.content)
          if (c.type === "tool_result") log(`tool_result is_error=${c.is_error ?? false} ${(typeof c.content === "string" ? c.content : JSON.stringify(c.content)).slice(0, 120).replace(/\n/g, " ")}`);
      } else if (m.type === "result") log(`result: subtype=${m.subtype} num_turns=${m.num_turns} denials=${m.permission_denials.length}`);
      yield m;
    }
  })();
};

const rt = new ClaudeRuntime({ scopes: new SystemdScopes(), limits: { memoryMax: "2G", tasksMax: 256 }, query: wrapped });
const spec: TurnSpec = {
  turnId: `t-${mode}`, sessionId: "s-probe-50", cwd, model: null, effort: null, conversationId: null, prompt,
  env: { SAN_TURN: `t-${mode}` }, unit: `san-probe-50-${mode}.scope`,
  // 測った当時の口（forceAsk = 必ず訊く型だけ ask）と同じ振る舞いを、今の口（judge）で再現する
  judge: (tool, input) => (mustAsk(cwd, tool, input, ruleEnv) ? "ask" : "pass"),
};
for await (const e of rt.run(spec)) {
  if (e.type === "permission_request") {
    const allow = a["allow-skill"] === true && e.tool === "Skill";
    log(`canUseTool（permission_request）: ${e.tool} ${JSON.stringify(e.input).slice(0, 120)} → ${allow ? "allow" : "deny"}`);
    rt.answer(spec.turnId, allow ? { requestId: e.requestId, behavior: "allow" } : { requestId: e.requestId, behavior: "deny", message: "probe で断る" });
  } else if (e.type === "error") log(`error kind=${e.kind} ${e.message.slice(0, 120)}`);
  else if (e.type === "result") log(`result modelCalls=${e.usage.modelCalls}`);
}
log(`印: ${existsSync(mark) ? "出来た" : "無い"}`);
