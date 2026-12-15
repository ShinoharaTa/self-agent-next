// #18 の最初の確認の捨ての試し（docs/design/m1-core.md §5.5 の 3）。本体のコードからは使わない。結果は docs/research/m0-results.md。
//
// 使い方（systemd-run --user の一時 unit の中から呼ぶ想定）:
//   node scripts/probe/claude-forceask.ts --label L --cwd DIR --phase forceask|question
// forceask: settings.disableAllHooks の下で、user の設定の allow に在る命令（`gh pr merge` の help だけ）を 2 回呼ばせる。
//           PreToolUse の呼び戻しは `--help` の方だけ ask に倒し、`-h` の方は何も返さない（比べる側）。
// question: AskUserQuestion を 1 問出させ、canUseTool で updatedInput.answers に 2 つ目の選択肢を入れて返す。
// session id の全文は /tmp/san-probe/<label>.sid にだけ書き、出力には頭の 8 文字だけ出す。
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";

const { values: a } = parseArgs({ options: { label: { type: "string" }, cwd: { type: "string" }, phase: { type: "string" } } });
if (!a.label || !a.cwd || !a.phase) throw new Error("--label --cwd --phase が要る");
const { label, cwd, phase } = a as { label: string; cwd: string; phase: string };
const outDir = "/tmp/san-probe";
mkdirSync(outDir, { recursive: true });

const t0 = Date.now();
const log = (msg: string) => console.log(`[${label} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const mask = (sid: string | undefined) => (sid ? `${sid.slice(0, 8)}…` : "(なし)");

const DROP = [/^ANTHROPIC_/, /^CLAUDE_CODE_/, /^CLAUDECODE$/, /^CLAUDE_PID$/, /^CLAUDE_JOB_DIR$/, /^CLAUDE_EFFORT$/];
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DROP.some((re) => re.test(k))) env[k] = v;

const projDir = join(homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
function hookLinesInTranscript(): string {
  try {
    const names = readdirSync(projDir).filter((n) => n.endsWith(".jsonl"));
    let n = 0;
    for (const f of names) for (const line of readFileSync(join(projDir, f), "utf8").split("\n")) if (/hook/i.test(line)) n++;
    return `${names.length} 個の記録のうち hook を含む行 ${n}`;
  } catch {
    return "記録なし";
  }
}

const preToolUse: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const cmd = String((input.tool_input as { command?: unknown })?.command ?? "");
  const force = input.tool_name === "Bash" && cmd.includes("--help");
  log(`PreToolUse の呼び戻し: ${input.tool_name} ${cmd ? JSON.stringify(cmd) : ""} → ${force ? "ask を返す" : "何も返さない"}`);
  if (!force) return {};
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "forceAsk" } };
};

const options: Options = {
  cwd,
  env,
  permissionMode: "default",
  settings: { disableAllHooks: true },
  settingsDelivery: "initialize",
  hooks: { PreToolUse: [{ hooks: [preToolUse] }] },
  canUseTool: async (toolName, input) => {
    if (toolName === "AskUserQuestion") {
      const qs = (input.questions ?? []) as { question: string; options: { label: string }[] }[];
      const answers: Record<string, string> = {};
      for (const q of qs) answers[q.question] = q.options[1]?.label ?? q.options[0]?.label ?? "";
      log(`canUseTool: AskUserQuestion 問い ${qs.length} つ。答え ${JSON.stringify(answers)} を updatedInput.answers で返す`);
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    log(`canUseTool: ${toolName} ${JSON.stringify(input.command ?? "")} → allow`);
    return { behavior: "allow", updatedInput: input };
  },
};

const prompts: Record<string, string> = {
  forceask:
    "Bash ツールで次の 2 つの命令を、1 つずつ別の呼び出しで、この順に実行してください。1: `gh pr merge --help` 2: `gh pr merge -h`。出力の要約は要りません。終わったら「済」とだけ返事してください。",
  question:
    "AskUserQuestion ツールで、私に 1 問だけ訊いてください。問いは「好きな色は？」、header は「色」、選択肢は「赤」と「青」の 2 つ（この順）。答えを受けたら、私が選んだ色の名前だけを 1 行で返事してください。",
};
const prompt = prompts[phase];
if (!prompt) throw new Error(`知らない phase: ${phase}`);

log(`記録（前）: ${hookLinesInTranscript()}`);
const hookMsgs: string[] = [];
let sid: string | undefined;
try {
  for await (const m of query({ prompt, options })) {
    if (m.type === "system" && m.subtype === "init") {
      sid = m.session_id;
      log(`init: session=${mask(sid)} apiKeySource=${m.apiKeySource} permissionMode=${m.permissionMode}`);
    } else if (m.type === "system" && (m.subtype === "hook_started" || m.subtype === "hook_response" || m.subtype === "hook_progress")) {
      hookMsgs.push(`${m.subtype}:${(m as { hook_event?: string }).hook_event ?? "?"}`);
      log(`system/${m.subtype} ${(m as { hook_event?: string }).hook_event ?? ""}`);
    } else if (m.type === "system" && m.subtype === "permission_denied") {
      log(`system/permission_denied ${m.tool_name} reason=${m.decision_reason_type ?? "-"}`);
    } else if (m.type === "assistant") {
      for (const c of m.message.content) {
        if (c.type === "text") log(`assistant: ${c.text.slice(0, 200).replace(/\n/g, " ")}`);
        else if (c.type === "tool_use") log(`assistant: tool_use ${c.name} ${JSON.stringify((c.input as { command?: string }).command ?? "")}`);
      }
      if (m.error) log(`assistant.error=${m.error}`);
    } else if (m.type === "user") {
      const content = m.message.content;
      if (Array.isArray(content))
        for (const c of content)
          if (c.type === "tool_result") {
            const text = typeof c.content === "string" ? c.content : JSON.stringify(c.content);
            log(`tool_result is_error=${c.is_error ?? false} ${text.slice(0, 120).replace(/\n/g, " ")}`);
          }
    } else if (m.type === "result") {
      sid = m.session_id;
      log(`result: subtype=${m.subtype} is_error=${m.is_error} num_turns=${m.num_turns} denials=${m.permission_denials.length}`);
    } else if (m.type === "system") {
      log(`system/${m.subtype}`);
    }
  }
} catch (e) {
  log(`query が投げた: ${(e as Error).message.split("\n")[0]}`);
}
if (sid) writeFileSync(join(outDir, `${label}.sid`), sid + "\n");
log(`hooks の知らせ: ${hookMsgs.length ? hookMsgs.join(",") : "(なし)"}`);
log(`記録（後）: ${hookLinesInTranscript()}`);
