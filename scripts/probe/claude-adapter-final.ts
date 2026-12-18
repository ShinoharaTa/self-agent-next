// #18 の仕上げの確認の捨ての試し（docs/design/m1-core.md §10 の #18 の 5 行目）。本体のコードからは使わない。結果は PR に書く。
// 本物の ClaudeRuntime と SystemdScopes で 2 ターン回す:
//   f1: Bash を必ず訊かせ、permission_request が来たら cancel する（終了コード 143 → stopped・scope が消える）
//   f2: f1 の会話を resume し、AskUserQuestion を 1 問出させて答える（1 ターン通る・usage・質問の答え・resume）
// 親の環境に偽の ANTHROPIC_API_KEY を置く（子に渡れば認証で落ちる）。session id は頭の 8 文字だけ出す。
//   node scripts/probe/claude-adapter-final.ts --cwd DIR
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SystemdScopes } from "../../src/os/scope.ts";
import { ClaudeRuntime } from "../../src/runtime/claude/adapter.ts";
import type { Event, TurnSpec } from "../../src/runtime/types.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" } } });
if (!a.cwd) throw new Error("--cwd が要る");
const cwd = a.cwd;
const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const mask = (s: string) => `${s.slice(0, 8)}…`;
const PREFIX = "san-probe-18-";

const scopes = new SystemdScopes();
const rt = new ClaudeRuntime({
  scopes, limits: { memoryMax: "2G", tasksMax: 256 },
  parentEnv: { ...process.env, ANTHROPIC_API_KEY: "dummy-not-a-key" },
});

const projDir = join(homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
function sessionStartLines(): number {
  try {
    let n = 0;
    for (const f of readdirSync(projDir).filter((x) => x.endsWith(".jsonl")))
      for (const line of readFileSync(join(projDir, f), "utf8").split("\n")) if (line.includes("SessionStart")) n++;
    return n;
  } catch {
    return 0;
  }
}
// cwd が作業フォルダのプロセスの数（子孫が残っていないか）
function procsInCwd(): number {
  let n = 0;
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) === cwd) n++;
    } catch {}
  }
  return n;
}

function spec(turnId: string, prompt: string, conversationId: string | null): TurnSpec {
  return {
    turnId, sessionId: "s-probe", cwd, model: null, effort: null, conversationId, prompt,
    env: { SAN_TURN: turnId }, unit: `${PREFIX}${turnId}.scope`, judge: (tool) => (tool === "Bash" ? "ask" : "pass"),
  };
}

function show(e: Event): string {
  switch (e.type) {
    case "started": return `started ${mask(e.conversationId)}`;
    case "result": return `result ${mask(e.conversationId)} usage=${JSON.stringify(e.usage)}`;
    case "error": return `error kind=${e.kind} message=${e.message.slice(0, 120)}`;
    case "text": return `text ${e.text.slice(0, 160).replace(/\n/g, " ")}`;
    case "quota": return `quota ${e.status} ${e.window}`;
    case "permission_request": return `permission_request ${e.tool} ${JSON.stringify(e.input).slice(0, 80)}`;
    case "question": return `question ${JSON.stringify(e.questions.map((q) => [q.question, q.options.map((o) => o.label)]))}`;
    default: return e.type;
  }
}

log(`SessionStart の行（前）: ${sessionStartLines()}`);

// f1
let conversationId: string | null = null;
const f1 = spec("f1", "Bash ツールで `sleep 60 && echo done` を実行して、出力を 1 行で返事してください。", null);
for await (const e of rt.run(f1)) {
  log(`f1: ${show(e)}`);
  if (e.type === "started") conversationId = e.conversationId;
  if (e.type === "permission_request") {
    log(`f1: 止める前の scope: ${JSON.stringify(await scopes.list(PREFIX))}`);
    await rt.cancel("f1");
    log("f1: cancel が解決した");
  }
}
log(`f1 の後: scope ${JSON.stringify(await scopes.list(PREFIX))}・cwd のプロセス ${procsInCwd()}`);
if (!conversationId) throw new Error("f1 で started が来なかった");

// f2
const f2 = spec("f2", "さっき私が実行を頼んだ命令は何でしたか？ 答える前に、AskUserQuestion ツールで「続けますか？」と 1 問だけ訊いてください（header は「続ける」、選択肢は「はい」「いいえ」の順）。答えを受けたら「<命令> / <私の答え>」の形で 1 行だけ返事してください。命令は実行しないでください。", conversationId);
for await (const e of rt.run(f2)) {
  log(`f2: ${show(e)}`);
  if (e.type === "question") {
    const q = e.questions[0]!;
    rt.answer("f2", { requestId: e.requestId, behavior: "allow", answers: { [q.question]: q.options[1]?.label ?? "" } });
  }
  if (e.type === "permission_request") rt.answer("f2", { requestId: e.requestId, behavior: "deny", message: "実行しないで" });
}
log(`f2 の後: scope ${JSON.stringify(await scopes.list(PREFIX))}・cwd のプロセス ${procsInCwd()}`);
log(`SessionStart の行（後）: ${sessionStartLines()}`);
