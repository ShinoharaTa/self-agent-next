// D4 の要約の囲いの実測の捨ての試し。本体のコードからは使わない。結果は docs/research/m0-results.md「D4」。
//   node scripts/probe/claude-summary.ts --cwd DIR --case long|short
//   本物の ClaudeRuntime（固定の追記 APPEND のまま。SystemdScopes。scope は san-probe-d4-<case>.scope）で 1 ターン回し、
//   最後の返事に <san-summary> の囲いが在るか・中の 3 つの見出し・字数を出す。返事の中身は出さない（形だけ）
//   道具は使わせない（judge は全部 ask・canUseTool に来た物は断る）
import { mkdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { extractSummary, summarize } from "../../src/core/digest.ts";
import { SystemdScopes } from "../../src/os/scope.ts";
import { ClaudeRuntime } from "../../src/runtime/claude/adapter.ts";
import type { TurnSpec } from "../../src/runtime/types.ts";

const PROMPTS: Record<string, string> = {
  long: "道具は使わずに答えてください。SQLite の WAL モードの利点と注意点を、運用の観点で詳しく説明してください（見出しつき、800 字以上）。",
  short: "道具は使わずに答えてください。1 + 1 は？",
};
const { values: a } = parseArgs({ options: { cwd: { type: "string" }, case: { type: "string" } } });
if (!a.cwd || !a.case || !PROMPTS[a.case]) throw new Error("--cwd と --case long|short が要る");
mkdirSync(a.cwd, { recursive: true });
writeFileSync(`${a.cwd}/README.txt`, "probe\n");
const rt = new ClaudeRuntime({ scopes: new SystemdScopes(), limits: { memoryMax: "2G", tasksMax: 256 } });
const spec: TurnSpec = {
  turnId: `t-d4-${a.case}`, sessionId: "s-probe-d4", cwd: a.cwd, model: null, effort: null, conversationId: null,
  prompt: `[2026-12-18 20:00 +09:00 出どころ=owner 入口=cli]\n${PROMPTS[a.case]}`,
  env: { SAN_TURN: `t-d4-${a.case}` }, unit: `san-probe-d4-${a.case}.scope`, judge: () => "ask",
};
let last = "";
let texts = 0;
for await (const e of rt.run(spec)) {
  if (e.type === "text") { last = e.text; texts++; }
  else if (e.type === "permission_request") rt.answer(spec.turnId, { requestId: e.requestId, behavior: "deny", message: "道具は使わない" });
  else if (e.type === "error") console.log(`error kind=${e.kind} ${e.message.slice(0, 120)}`);
  else if (e.type === "result") console.log(`result modelCalls=${e.usage.modelCalls}`);
}
const s = extractSummary(last);
const d = summarize(last);
const opens = last.split("<san-summary>").length - 1;
console.log(JSON.stringify({
  case: a.case, texts, replyChars: [...last].length, opens, closed: last.includes("</san-summary>"), atEnd: /<\/san-summary>\s*$/.test(last),
  summaryChars: s === null ? null : [...s].length,
  labels: s === null ? null : ["結論", "あなたがやる事", "確かめた事"].map((l) => s.includes(l)),
  source: d.source, cut: d.cut,
}));
