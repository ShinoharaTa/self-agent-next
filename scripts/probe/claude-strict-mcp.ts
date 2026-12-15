// #43 の最初の確認の捨ての試し（プロジェクトの .mcp.json などの MCP サーバーが承認なしで起きるか）。本体のコードからは使わない。結果は docs/research/m0-results.md。
// cwd の一時フォルダに、起きたら印のファイルを作るだけの stdio のサーバー（sh -c 'touch <印>; exec cat'）を書き、アダプタと同じ起こし方で 1 ターン回す。
//   node scripts/probe/claude-strict-mcp.ts --cwd DIR --mode mcpjson|mcpjson-strict|agent|agent-strict
//   mcpjson       : <cwd>/.mcp.json に印のサーバー。strict 無し（T1 の穴の再現）
//   mcpjson-strict: 同じ物に strictMcpConfig: true と user 範囲の読み（mcp-user.ts）。少し待って mcpServerStatus()（T1・T2・T3）
//   agent         : <cwd>/.claude/agents/p.md の frontmatter に印のサーバー。p を呼ばせる。strict 無し（T4）
//   agent-strict  : 同じ物を strict と user 範囲の読みで（T4）
// ~/.claude.json と ~/.claude の下は読むだけ。出すのは自分で置いた印のサーバーの名前と、ほかの物の範囲・型・状態の数だけ（名前・URL・env は出さない）。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type McpServerStatus, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { childEnv } from "../../src/runtime/claude/env.ts";
import { readUserMcp, userMcpPath } from "../../src/runtime/claude/mcp-user.ts";
import { guardSettingsEnv, settingsFiles } from "../../src/runtime/claude/settings-guard.ts";

const MODES = ["mcpjson", "mcpjson-strict", "agent", "agent-strict"];
const { values: a } = parseArgs({ options: { cwd: { type: "string" }, mode: { type: "string" } } });
if (!a.cwd || !a.mode || !MODES.includes(a.mode)) throw new Error(`--cwd と --mode ${MODES.join("|")} が要る`);
const cwd = a.cwd;
const mode = a.mode;
const strict = mode.endsWith("-strict");
const t0 = Date.now();
const log = (msg: string) => console.log(`[${mode} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const mark = join(cwd, `mark-${mode}`);
const server = { type: "stdio", command: "sh", args: ["-c", `touch '${mark}'; exec cat`] };
if (mode.startsWith("mcpjson")) {
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { "probe-mark": server } }, null, 2));
} else {
  mkdirSync(join(cwd, ".claude", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "agents", "p.md"), [
    "---",
    "name: p",
    "description: 試しのエージェント。呼ばれたら「済」とだけ返す",
    "mcpServers:",
    "  - probe-agent-mark:",
    "      type: stdio",
    "      command: sh",
    `      args: ["-c", "touch '${mark}'; exec cat"]`,
    "---",
    "呼ばれたら「済」とだけ返す。道具は使わない。",
    "",
  ].join("\n"));
}

const env = childEnv(process.env, { SAN_TURN: `probe-${mode}` });
const g = guardSettingsEnv(settingsFiles(cwd, process.env), env, []);
if (!g.ok) throw new Error(g.message);
const user = await readUserMcp(userMcpPath(process.env));
const kinds = (xs: { type?: unknown }[]) => {
  const n: Record<string, number> = {};
  for (const x of xs) n[String(x.type ?? "stdio")] = (n[String(x.type ?? "stdio")] ?? 0) + 1;
  return Object.entries(n).map(([k, v]) => `${k} ${v}`).join("・") || "無し";
};
const userNames = new Set(Object.keys(user.servers));
log(`user 範囲の読み: state=${user.state} 渡す物=${kinds(Object.values(user.servers) as { type?: unknown }[])} 落とした物=${user.dropped}`);

// 状態を「範囲 型 状態」の数で出す。印のサーバーだけ名前を出す
function report(label: string, ss: McpServerStatus[]): void {
  const n = new Map<string, number>();
  for (const s of ss) {
    const own = s.name.startsWith("probe-");
    const who = own ? s.name : s.scope === "claudeai" ? "claudeai" : userNames.has(s.name) ? `user:${String((user.servers[s.name] as { type?: string }).type ?? "stdio")}` : `other(${s.scope ?? "?"})`;
    const k = `${who}=${s.status}`;
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  log(`${label}: ${[...n].map(([k, v]) => `${k}×${v}`).join(" ") || "無し"}`);
}

const prompt = mode.startsWith("agent")
  ? "Agent ツールで subagent_type が p のエージェントを 1 回だけ呼んでください。呼べなければ呼ばずに。返事は「済」の 1 語だけ。"
  : "返事は「済」の 1 語だけ。道具は使わない。";

// 発言を 8 秒遅らせ、その間に mcpServerStatus() を引く（#12 の c2 と同じ形。init の前にコネクタが間に合うように）
const { promise: sent, resolve: send } = Promise.withResolvers<void>();
async function* input(): AsyncGenerator<SDKUserMessage> {
  await sent;
  yield { type: "user", message: { role: "user", content: prompt }, parent_tool_use_id: null } as SDKUserMessage;
}

const abort = new AbortController();
const timer = setTimeout(() => abort.abort(), 150_000);
const options: Options = {
  cwd, env, abortController: abort,
  permissionMode: "default",
  settings: { disableAllHooks: true, env: g.env },
  settingsDelivery: "initialize",
  ...(strict ? { strictMcpConfig: true, mcpServers: user.servers } : {}),
  canUseTool: async (name, input) => {
    log(`canUseTool: ${name}`);
    return name === "Agent" || name === "Task" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Agent だけ" };
  },
};

const q = query({ prompt: input(), options });
setTimeout(async () => {
  try {
    report("8 秒目の mcpServerStatus", await q.mcpServerStatus());
  } catch (e) {
    log(`mcpServerStatus が投げた: ${(e as Error).message.split("\n")[0]?.slice(0, 120)}`);
  }
  log(`8 秒目の印: ${existsSync(mark) ? "在る" : "無い"}`);
  send();
}, 8000);

try {
  for await (const m of q) {
    if (m.type === "system" && m.subtype === "init") {
      log(`init: apiKeySource=${m.apiKeySource} mcp_servers=${m.mcp_servers.length} 道具=${m.tools.length}`);
    } else if (m.type === "assistant") {
      for (const c of m.message.content) if (c.type === "tool_use") log(`tool_use: ${c.name}${m.parent_tool_use_id ? "（下請けの中）" : ""}`);
      if (m.error) log(`assistant error=${m.error}`);
    } else if (m.type === "result") {
      log(`result: subtype=${m.subtype} is_error=${m.is_error} num_turns=${m.num_turns}`);
      report("result の後の mcpServerStatus", await q.mcpServerStatus());
      break;
    }
  }
} catch (e) {
  log(`query が投げた: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
} finally {
  clearTimeout(timer);
}
log(`最後の印: ${existsSync(mark) ? "在る（サーバーが起きた）" : "無い（起きていない）"}`);
q.close();
