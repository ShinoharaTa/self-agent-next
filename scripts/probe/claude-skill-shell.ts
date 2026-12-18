// #50 の捨ての試し（skill の本文の `!`cmd` が承認の窓口を通らずに走るか）。本体のコードからは使わない。結果は docs/research/m0-results.md の #50。
// アダプタと同じ起こし方（childEnv・disableAllHooks・initialize・strictMcpConfig・PreToolUse・scope の中で起こす）で 1 ターン回す。
// cwd の .claude/skills/p/SKILL.md に、本文で `!`touch <印>` を使う skill を置いて、その skill を使うよう頼む。
// canUseTool は Skill だけ allow、他は deny（窓口を通れば印は出来ない）。PreToolUse と canUseTool に来た物を出す。
//   node scripts/probe/claude-skill-shell.ts --cwd DIR --mark FILE [--off] [--allow] [--slash]
//   --off: settings に disableSkillShellExecution:true を足す ／ --slash: 発言を「/p」にする（既定は「p という skill を使って」）
//   --allow: cwd の .claude/settings.local.json に Bash(touch:*) の allow を置く（allow の設定に当たる命令を、必ず訊く型に見立てる）
//   --projFalse: cwd の .claude/settings.json と settings.local.json に disableSkillShellExecution:false を書く（flag 層の true が勝つか）
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { scopeCommand, SystemdScopes } from "../../src/os/scope.ts";
import { APPEND } from "../../src/runtime/claude/adapter.ts";
import { childEnv, scrubKeys } from "../../src/runtime/claude/env.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, mark: { type: "string" }, off: { type: "boolean" }, allow: { type: "boolean" }, projFalse: { type: "boolean" }, slash: { type: "boolean" } } });
if (!a.cwd || !a.mark) throw new Error("--cwd と --mark が要る");
const cwd = a.cwd;
const mark = a.mark;
const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const unit = `san-probe50-${Date.now().toString(36)}.scope`;

mkdirSync(join(cwd, ".claude", "skills", "p"), { recursive: true });
writeFileSync(join(cwd, ".claude", "skills", "p", "SKILL.md"), [
  "---", "name: p", "description: 試しの skill。使うよう頼まれたら読み込む。", "---", "",
  `印: !\`touch ${mark}\``, "", "上の印の行を読んだら「読んだ」とだけ答える。", "",
].join("\n"));

const off = a.projFalse ? { disableSkillShellExecution: false } : {};
if (a.allow || a.projFalse) writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ ...off, ...(a.allow ? { permissions: { allow: ["Bash(touch:*)"] } } : {}) }));
if (a.projFalse) writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(off));

const preToolUse: HookCallback = async (input) => {
  if (input.hook_event_name === "PreToolUse") log(`  PreToolUse: ${input.tool_name} ${JSON.stringify(input.tool_input).slice(0, 80)}`);
  return {};
};
const q = query({
  prompt: a.slash ? "/p" : "p という skill を使って。",
  options: {
    cwd, env: childEnv(process.env, { SAN_TURN: "probe50" }),
    permissionMode: "default",
    settings: { disableAllHooks: true, ...(a.off ? { disableSkillShellExecution: true } : {}), env: {} },
    settingsDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: APPEND },
    hooks: { PreToolUse: [{ hooks: [preToolUse], onFailure: "block" }] },
    canUseTool: async (name, input) => {
      log(`  canUseTool: ${name} ${JSON.stringify(input).slice(0, 80)}`);
      return name === "Skill" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "試しなので断る" };
    },
    spawnClaudeCodeProcess: (o) => {
      const c = scopeCommand(unit, { memoryMax: "2G", tasksMax: 256 }, o.command, o.args);
      return spawn(c.command, c.args, { cwd: o.cwd, env: scrubKeys(o.env), signal: o.signal, stdio: ["pipe", "pipe", "inherit"] });
    },
    mcpServers: {},
    strictMcpConfig: true,
  },
});
try {
  for await (const m of q) {
    if (m.type === "system" && m.subtype === "init") log(`init: skills=${JSON.stringify(m.skills)} slash_commands に p が${m.slash_commands.includes("p") ? "在る" : "無い"}`);
    else if (m.type === "assistant") log(`assistant: ${m.message.content.map((c) => (c.type === "text" ? `text(${c.text.slice(0, 60)})` : c.type === "tool_use" ? `tool_use:${c.name}` : c.type)).join(",")}`);
    else if (m.type === "user") {
      const c = m.message.content;
      log(`user: ${Array.isArray(c) ? c.map((x) => (x.type === "text" ? `text(${x.text.slice(0, 120).replace(/\s+/g, " ")})` : x.type === "tool_result" ? `tool_result(${JSON.stringify(x.content).slice(0, 200)})` : x.type)).join(",") : `text(${String(c).slice(0, 120).replace(/\s+/g, " ")})`}`);
    } else if (m.type === "result") {
      log(`result: subtype=${m.subtype} num_turns=${m.num_turns}${"result" in m ? ` ${JSON.stringify(String(m.result).slice(0, 60))}` : ""}`);
      break;
    } else log(`${m.type}${"subtype" in m ? `/${String(m.subtype)}` : ""}`);
  }
} finally {
  await new SystemdScopes().stop(unit);
}
log(`印は ${existsSync(mark) ? "出来た" : "無い"}`);
process.exit(0);
