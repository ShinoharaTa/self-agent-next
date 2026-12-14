// M0 の捨ての試し（issue #11）。Agent SDK で 1 ターン回し、確かめたい事を標準出力に出す。
// 本体のコードからは使わない。結果は docs/research/m0-results.md。
//
// 使い方（systemd-run --user の一時 unit の中から呼ぶ想定）:
//   node scripts/probe/claude-runtime.ts --label L --cwd DIR --prompt TEXT
//     [--resume SID_FILE]           前の試しが書いた session id のファイルから再開する
//     [--scope-unit NAME]           子の claude を systemd-run --user --scope の一時 unit の中に起こす
//     [--plant-orphan]              scope の中に setsid で親から外れた sleep を 1 つ置く（子孫が残らないかを見る）
//     [--stop-at-init]              system/init を受けたら scope の unit を止める（ターンの途中で止める）
//     [--hold-permission-min N]     canUseTool を N 分待たせてから許可する（permissionMode は default）
// session id の全文は /tmp/san-probe/<label>.sid にだけ書き、出力には頭の 8 文字だけ出す。
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type Options, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

const { values: a } = parseArgs({
  options: {
    label: { type: "string" },
    cwd: { type: "string" },
    prompt: { type: "string" },
    resume: { type: "string" },
    "scope-unit": { type: "string" },
    "plant-orphan": { type: "boolean", default: false },
    "stop-at-init": { type: "boolean", default: false },
    "hold-permission-min": { type: "string" },
  },
});
if (!a.label || !a.cwd || !a.prompt) throw new Error("--label --cwd --prompt が要る");
const label = a.label;
const cwd = a.cwd;
const outDir = "/tmp/san-probe";
mkdirSync(outDir, { recursive: true });

const t0 = Date.now();
const log = (msg: string) => console.log(`[${label} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const mask = (sid: string | undefined) => (sid ? `${sid.slice(0, 8)}…` : "(なし)");

// 子に渡さない環境変数。在るとサブスクより優先される物と、親の Claude Code のセッションの印。
const DROP = [/^ANTHROPIC_/, /^CLAUDE_CODE_OAUTH_TOKEN$/, /^CLAUDECODE$/, /^CLAUDE_CODE_/, /^CLAUDE_PID$/, /^CLAUDE_JOB_DIR$/, /^CLAUDE_EFFORT$/];
const env: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(process.env)) if (!DROP.some((re) => re.test(k))) env[k] = v;
log(`落とした後に残る ANTHROPIC_/CLAUDE 系: ${Object.keys(env).filter((k) => /ANTHROPIC|CLAUDE/.test(k)).join(",") || "(なし)"}`);
log(`自分の cgroup: ${readFileSync("/proc/self/cgroup", "utf8").trim().split("/").pop()}`);

// ~/.claude/projects/<cwd を - に置き換えた名前>/ の .jsonl の数と行数。
const projDir = join(homedir(), ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
function transcripts(): string {
  let names: string[];
  try {
    names = readdirSync(projDir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return "フォルダ無し";
  }
  const parts = names.map((n) => `${mask(n.replace(/\.jsonl$/, ""))}=${readFileSync(join(projDir, n), "utf8").split("\n").filter(Boolean).length}行`);
  return `${names.length} 個 [${parts.join(", ")}]`;
}
log(`記録（前）: ${transcripts()}`);

const scopeUnit = a["scope-unit"];
function unitState(unit: string): string {
  try {
    return execFileSync("systemctl", ["--user", "show", `${unit}.scope`, "-p", "ActiveState,SubState,TasksCurrent,ControlGroup", "--value"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .join(" / ");
  } catch (e) {
    return `読めない: ${(e as Error).message.split("\n")[0]}`;
  }
}

// 子の claude を一時 scope の中で起こす。systemd-run --scope は scope を作って自分をそこへ移し、コマンドを exec する。
function spawnInScope(o: SpawnOptions) {
  if (!scopeUnit) throw new Error("scope-unit が無い");
  const inner = a["plant-orphan"]
    ? ["sh", "-c", '(setsid sleep 900 >/dev/null 2>&1 &); exec "$@"', "sh", o.command, ...o.args]
    : [o.command, ...o.args];
  const args = ["--user", "--scope", "--quiet", `--unit=${scopeUnit}`, "-p", "MemoryMax=2G", "-p", "TasksMax=256", "--", ...inner];
  log(`spawn: systemd-run --user --scope --unit=${scopeUnit} … ${o.command.split("/").pop()}`);
  return spawn("systemd-run", args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "inherit"], signal: o.signal });
}

const holdMin = a["hold-permission-min"] ? Number(a["hold-permission-min"]) : undefined;
const options: Options = {
  cwd,
  env,
  ...(a.resume ? { resume: readFileSync(a.resume, "utf8").trim() } : {}),
  ...(scopeUnit ? { spawnClaudeCodeProcess: spawnInScope } : {}),
  ...(holdMin !== undefined
    ? {
        permissionMode: "default" as const,
        canUseTool: async (toolName: string, input: Record<string, unknown>) => {
          log(`canUseTool: ${toolName} を受けた。${holdMin} 分待たせる`);
          await new Promise((r) => setTimeout(r, holdMin * 60_000));
          log(`canUseTool: ${holdMin} 分たった。許可を返す`);
          return { behavior: "allow" as const, updatedInput: input };
        },
      }
    : {}),
};

let sid: string | undefined;
let turns = 0;
try {
  for await (const m of query({ prompt: a.prompt, options })) {
    if (m.type === "system" && m.subtype === "init") {
      sid = m.session_id;
      log(`init: session=${mask(sid)} apiKeySource=${m.apiKeySource} claude=${m.claude_code_version} model=${m.model} permissionMode=${m.permissionMode} cwd=${m.cwd === cwd ? "指定どおり" : "違う"}`);
      if (scopeUnit) log(`scope（init の時）: ${unitState(scopeUnit)}`);
      if (a["stop-at-init"] && scopeUnit) {
        log(`systemctl --user stop ${scopeUnit}.scope`);
        execFileSync("systemctl", ["--user", "stop", `${scopeUnit}.scope`]);
        log(`scope（止めた後）: ${unitState(scopeUnit)}`);
      }
    } else if (m.type === "assistant") {
      for (const c of m.message.content) {
        if (c.type === "text") log(`assistant: ${c.text.slice(0, 200).replace(/\n/g, " ")}`);
        else if (c.type === "tool_use") log(`assistant: tool_use ${c.name}`);
      }
    } else if (m.type === "result") {
      turns = m.num_turns;
      sid = m.session_id;
      log(`result: subtype=${m.subtype} is_error=${m.is_error} num_turns=${m.num_turns} session=${mask(sid)} duration_ms=${m.duration_ms}`);
    } else if (m.type === "system") {
      log(`system/${m.subtype}`);
    } else if (m.type === "rate_limit_event") {
      log(`rate_limit_event: status=${m.rate_limit_info.status} type=${m.rate_limit_info.rateLimitType ?? "-"} resetsAt=${m.rate_limit_info.resetsAt ?? "-"}`);
    }
  }
} catch (e) {
  log(`query が投げた: ${(e as Error).message.split("\n")[0]}`);
}
if (sid) writeFileSync(join(outDir, `${label}.sid`), sid + "\n");
log(`num_turns=${turns}`);
log(`記録（後）: ${transcripts()}`);
if (scopeUnit) log(`scope（終わった後）: ${unitState(scopeUnit)}`);
