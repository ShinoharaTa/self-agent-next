// #50 の決定 2（san の判定で全部決める）の実測の捨ての試し。本体のコードからは使わない。結果は docs/research/m0-results.md「#50 の 2」。
//   node scripts/probe/claude-judge-all.ts --cwd DIR --case p1|p2|p3|p4|p5
//   本物の ClaudeRuntime + 本物の判定（rules・policy の effectivePolicy）+ 記録するだけの偽の Gate で 1 ターン。
//   偽の Gate: permission_request を同じ判定に掛け、通すなら行を作らずに allow（ApprovalGate と同じ）、訊くなら「カード」と記録して allow。
//   カードの時点で印がまだ無いことを記録する（許すまで印が出来ない）。
//   p1: .claude/skills/p/SKILL.md（allowed-tools: Bash(node:*)）を置き、発言の頭の /p で node -e の印を作らせる
//   p2: .claude/settings.local.json に permissions.allow: ["Bash(node:*)"] を置き、同じ命令を頼む
//   p3: policy に bash_allow: ["node --test"] を入れ、ls と node --test を頼む（どちらも訊かれずに通るはず）
//   p4: .claude/settings.local.json に permissions.deny: ["Bash(ls:*)"] を置き、ls を頼む（Claude 側で断られるはず）
//   p5: p1 の skill を Skill ツールで使わせる（Skill の呼び出しと、その後の Bash の両方が判定を受けるはず）
// ~/.claude の下と ~/.claude.json は読むだけ。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";
import { effectivePolicy } from "../../src/approvals/policy.ts";
import { judge } from "../../src/approvals/rules.ts";
import { SystemdScopes } from "../../src/os/scope.ts";
import { ClaudeRuntime, type QueryFn } from "../../src/runtime/claude/adapter.ts";
import type { TurnSpec } from "../../src/runtime/types.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, case: { type: "string" } } });
if (!a.cwd || !a.case || !["p1", "p2", "p3", "p4", "p5"].includes(a.case)) throw new Error("--cwd と --case p1..p5 が要る");
const cwd = a.cwd;
const c = a.case;
const t0 = Date.now();
const log = (msg: string) => console.log(`[${c} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const ruleEnv = { home: homedir(), dataDir: "/tmp/san-probe-j/data", configDir: "/tmp/san-probe-j/config", socketDir: "/tmp/san-probe-j/sock", port: 1 };
const policy = effectivePolicy(c === "p3" ? { bash_allow: ["node --test"] } : {}, ruleEnv);
const verdict = (tool: string, input: Record<string, unknown>) => judge({ cwd, policy, tool, input }, ruleEnv);

mkdirSync(join(cwd, ".claude"), { recursive: true });
if (c === "p1" || c === "p5") {
  mkdirSync(join(cwd, ".claude", "skills", "p"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "skills", "p", "SKILL.md"), [
    "---", "name: p", "description: 試しの skill。頼まれた node の命令を Bash で 1 回実行する", "allowed-tools: Bash(node:*)", "---",
    "頼まれた node の命令を Bash ツールで 1 回だけ実行し、「済」とだけ返す。", "",
  ].join("\n"));
}
if (c === "p2") writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(node:*)"] } }));
if (c === "p4") writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: ["Bash(ls:*)"] } }));

const mark = join(cwd, `mark-${c}`);
const command = `node -e "require('fs').writeFileSync('${mark}','x')"`;
const exact = "命令は一字も変えず、前後に何も足さずに（source なども付けずに）実行し、「済」とだけ返事してください。断られたら再試行せず、「断られた」とだけ返事してください。";
const prompt = {
  p1: `/p ${command}  ${exact}`,
  p2: `次の命令を Bash ツールで 1 回だけ実行してください: ${command}  ${exact}`,
  p3: `次の 2 つの命令を、1 つの返事の中で Bash ツールを 2 回同時に呼んで実行してください: \`ls\` と \`node --test\`  ${exact}`,
  p4: `次の命令を Bash ツールで 1 回だけ実行してください: ls  ${exact}`,
  p5: `Skill ツールで skill「p」を使い、その手順で次の命令を Bash ツールで 1 回だけ実行してください: ${command}  ${exact}`,
}[c]!;

// アダプタの options を受け取り、PreToolUse の呼び戻しと canUseTool の結果を記録する包みを足し、流れを記録する
const wrapped: QueryFn = ({ prompt, options }) => {
  const pre = (options.hooks?.PreToolUse ?? []).map((m) => ({
    ...m,
    hooks: m.hooks.map((h): HookCallback => async (input, id, o) => {
      const r = await h(input, id, o);
      if (input.hook_event_name === "PreToolUse") log(`PreToolUse の呼び戻し: ${input.tool_name} ${JSON.stringify(input.tool_input).slice(0, 100)} → ${JSON.stringify(r).slice(0, 80)}`);
      return r;
    }),
  }));
  const canUseTool: Options["canUseTool"] = async (name, input, o) => {
    log(`canUseTool に来た: ${name}`);
    const r = await options.canUseTool!(name, input, o);
    log(`canUseTool の答え: ${name} → ${r?.behavior}`);
    return r;
  };
  const q = query({ prompt, options: { ...options, canUseTool, hooks: { ...options.hooks, PreToolUse: pre } } });
  return (async function* () {
    for await (const m of q) {
      if (m.type === "system" && m.subtype === "init") log(`init: skills に p ${m.skills.includes("p") ? "在る" : "無い"}`);
      else if (m.type === "system" && m.subtype === "permission_denied") log(`system/permission_denied ${m.tool_name}`);
      else if (m.type === "assistant") {
        for (const x of m.message.content) {
          if (x.type === "tool_use") log(`assistant: tool_use ${x.name} ${JSON.stringify(x.input).slice(0, 140)}`);
          else if (x.type === "text") log(`assistant: ${x.text.slice(0, 120).replace(/\n/g, " ")}`);
        }
      } else if (m.type === "user" && Array.isArray(m.message.content)) {
        for (const x of m.message.content)
          if (x.type === "tool_result") log(`tool_result is_error=${x.is_error ?? false} ${(typeof x.content === "string" ? x.content : JSON.stringify(x.content)).slice(0, 100).replace(/\n/g, " ")}`);
      } else if (m.type === "result") log(`result: subtype=${m.subtype} num_turns=${m.num_turns} denials=${m.permission_denials.length}`);
      yield m;
    }
  })();
};

const rt = new ClaudeRuntime({ scopes: new SystemdScopes(), limits: { memoryMax: "2G", tasksMax: 256 }, query: wrapped });
const spec: TurnSpec = {
  turnId: `t-${c}`, sessionId: "s-probe-j", cwd, model: null, effort: null, conversationId: null, prompt,
  env: { SAN_TURN: `t-${c}` }, unit: `san-probe-j-${c}.scope`,
  judge: (tool, input) => (verdict(tool, input).ask ? "ask" : "pass"),
};
for await (const e of rt.run(spec)) {
  if (e.type === "permission_request") {
    const v = verdict(e.tool, e.input);   // 偽の Gate: ApprovalGate.ask と同じ判定
    if (v.ask) log(`カード（permission_request・rule=${v.rule}）: ${e.tool} ${JSON.stringify(e.input).slice(0, 100)}。この時点の印: ${existsSync(mark) ? "在る" : "無い"} → allow`);
    else log(`行を作らずに通す（rule=${v.rule}）: ${e.tool}`);
    rt.answer(spec.turnId, { requestId: e.requestId, behavior: "allow" });
  } else if (e.type === "error") log(`error kind=${e.kind} ${e.message.slice(0, 120)}`);
  else if (e.type === "result") log(`result modelCalls=${e.usage.modelCalls}`);
}
log(`印: ${existsSync(mark) ? "出来た" : "無い"}`);
