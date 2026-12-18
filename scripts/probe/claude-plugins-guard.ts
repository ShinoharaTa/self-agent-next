// #50 の決定 4（プロジェクトの enabledPlugins を user の値に戻す）の実測の捨ての試し。本体のコードからは使わない。結果は docs/research/m0-results.md「#50 の 4」。
//   node scripts/probe/claude-plugins-guard.ts --cwd DIR --case a0|a|b|c
//   user の設定の enabledPlugins から値が true の鍵を 1 つ取り（名前は出さない。数だけ）、その plugin の物が supportedCommands() に何個出るかを見る。
//   a0: <cwd>/.claude/settings.json でその plugin を false にし、守りの enabledPlugins を渡さずに引く（直す前の模し。発言を送らない＝モデルを呼ばない）
//   a : 同じ置き方で、本物の ClaudeRuntime で 1 ターン（守りが user の値に戻すはず）
//   b : nonexistent@nowhere を true にして、本物の ClaudeRuntime で 1 ターン（起きて、何も足されないはず）
//   c : プロジェクトの設定を置かずに、本物の ClaudeRuntime で 1 ターン（今までどおり）
// ~/.claude の下と ~/.claude.json は読むだけ。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { SystemdScopes } from "../../src/os/scope.ts";
import { APPEND, ClaudeRuntime, type QueryFn } from "../../src/runtime/claude/adapter.ts";
import { childEnv } from "../../src/runtime/claude/env.ts";
import { readUserMcp, userMcpPath } from "../../src/runtime/claude/mcp-user.ts";
import { guardSettingsEnv, settingsFiles } from "../../src/runtime/claude/settings-guard.ts";
import type { TurnSpec } from "../../src/runtime/types.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, case: { type: "string" } } });
if (!a.cwd || !a.case || !["a0", "a", "b", "c"].includes(a.case)) throw new Error("--cwd と --case a0|a|b|c が要る");
const cwd = a.cwd;
const c = a.case;
const t0 = Date.now();
const log = (msg: string) => console.log(`[${c} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const user = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8")) as { enabledPlugins?: Record<string, unknown> };
const id = Object.entries(user.enabledPlugins ?? {}).find(([, v]) => v === true)?.[0];
if (!id) {
  log("user に有効な plugin が無い。試せず");
  process.exit(0);
}
const short = id.split("@")[0]!;
const mine = (names: string[]) => names.filter((n) => n.startsWith(`${short}:`)).length;
const describe = (p: Record<string, unknown> | undefined) =>
  p === undefined ? "無し" : `${Object.keys(p).length} 個（その plugin=${JSON.stringify(p[id] ?? null)}・nonexistent@nowhere=${JSON.stringify(p["nonexistent@nowhere"] ?? null)}）`;

rmSync(join(cwd, ".claude"), { recursive: true, force: true });
mkdirSync(cwd, { recursive: true });
if (c !== "c") {
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: c === "b" ? { "nonexistent@nowhere": true } : { [id]: false } }));
}

if (c === "a0") {
  const env = childEnv(process.env, { SAN_TURN: "probe-50-4" });
  const g = guardSettingsEnv(settingsFiles(cwd, process.env), env, []);
  if (!g.ok) throw new Error(g.message);
  const mcp = await readUserMcp(userMcpPath(process.env));
  const abort = new AbortController();
  const options: Options = {
    cwd, env, permissionMode: "default",
    settings: { disableAllHooks: true, disableSkillShellExecution: true, env: g.env },   // enabledPlugins を渡さない
    settingsDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: APPEND },
    canUseTool: async () => ({ behavior: "deny", message: "probe" }),
    abortController: abort, mcpServers: mcp.servers, strictMcpConfig: true,
  };
  async function* input(): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>((r) => abort.signal.addEventListener("abort", () => r(), { once: true }));
  }
  const q = query({ prompt: input(), options });
  const drain = (async () => { try { for await (const _ of q) {} } catch {} })();
  const cmds = (await q.supportedCommands()).map((x) => x.name);
  log(`守りの enabledPlugins 無し: supportedCommands ${cmds.length} 個のうち、その plugin の物 ${mine(cmds)} 個`);
  abort.abort();
  q.close();
  await drain;
} else {
  // アダプタの options を受け取り、flag 層の enabledPlugins と supportedCommands() を記録する
  const wrapped: QueryFn = ({ prompt, options }) => {
    log(`flag 層の enabledPlugins: ${describe((options.settings as { enabledPlugins?: Record<string, unknown> }).enabledPlugins)}`);
    const q = query({ prompt, options });
    const cmds = q.supportedCommands().then((xs) => {
      const names = xs.map((x) => x.name);
      log(`supportedCommands ${names.length} 個のうち、その plugin の物 ${mine(names)} 個・nonexistent の物 ${names.filter((n) => n.startsWith("nonexistent:")).length} 個`);
    }, (e) => log(`supportedCommands が投げた: ${String(e).slice(0, 120)}`));
    return (async function* () {
      for await (const m of q) {
        if (m.type === "result") {
          await cmds;
          log(`result: subtype=${m.subtype} num_turns=${m.num_turns}`);
        }
        yield m;
      }
    })();
  };
  const rt = new ClaudeRuntime({ scopes: new SystemdScopes(), limits: { memoryMax: "2G", tasksMax: 256 }, query: wrapped });
  const spec: TurnSpec = {
    turnId: `t-${c}`, sessionId: "s-probe-50-4", cwd, model: null, effort: null, conversationId: null,
    prompt: "道具を使わずに「済」とだけ返事してください。", env: { SAN_TURN: `t-${c}` }, unit: `san-probe-50-4-${c}.scope`,
    judge: () => "ask",
  };
  for await (const e of rt.run(spec)) {
    if (e.type === "permission_request") rt.answer(spec.turnId, { requestId: e.requestId, behavior: "deny", message: "probe で断る" });
    else if (e.type === "error") log(`error kind=${e.kind} ${e.message.slice(0, 120)}`);
    else if (e.type === "result") log(`Event result modelCalls=${e.usage.modelCalls}`);
    else if (e.type === "text") log(`text: ${e.text.slice(0, 40)}`);
  }
}
rmSync(join(cwd, ".claude"), { recursive: true, force: true });
process.exit(0);
