// M0 の捨ての試し（issue #12）。Agent SDK で 1 ターン回し、init に載るコネクタと、枠の知らせの形を標準出力に出す。
// 本体のコードからは使わない。結果は docs/research/m0-results.md。
//
// 使い方（systemd-run --user の一時 unit の中から呼ぶ想定）:
//   node scripts/probe/connectors-ratelimit.ts --label L --cwd DIR --prompt TEXT [--no-setting-sources] [--wait-sec N]
//     --no-setting-sources   settingSources: [] にする（省くと既定。全部の設定を読む）
//     --wait-sec N           発言を送る前に N 秒、mcpServerStatus を 2 秒おきに見る（コネクタが後から届くかを見る）
// 道具は呼ばない（maxTurns: 1）。session id・アカウントの名前・メール・ID・URL は出さない。
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";

const { values: a } = parseArgs({
  options: {
    label: { type: "string" },
    cwd: { type: "string" },
    prompt: { type: "string" },
    "no-setting-sources": { type: "boolean", default: false },
    "wait-sec": { type: "string" },
  },
});
if (!a.label || !a.cwd || !a.prompt) throw new Error("--label --cwd --prompt が要る");
const label = a.label;
const cwd = a.cwd;

const t0 = Date.now();
const log = (msg: string) => console.log(`[${label} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

// 子に渡さない環境変数。claude-runtime.ts と同じ。
const DROP = [/^ANTHROPIC_/, /^CLAUDE_CODE_OAUTH_TOKEN$/, /^CLAUDECODE$/, /^CLAUDE_CODE_/, /^CLAUDE_PID$/, /^CLAUDE_JOB_DIR$/, /^CLAUDE_EFFORT$/];
const env: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(process.env)) if (!DROP.some((re) => re.test(k))) env[k] = v;
log(`落とした後に残る ANTHROPIC_/CLAUDE 系: ${Object.keys(env).filter((k) => /ANTHROPIC|CLAUDE/.test(k)).join(",") || "(なし)"}`);
log(`自分の cgroup: ${readFileSync("/proc/self/cgroup", "utf8").trim().split("/").pop()}`);

// 値の形だけ出す。数は桁、文字列は長さ。列挙らしい短い英字はそのまま。
function shape(v: unknown): string {
  if (typeof v === "number") return `number(${String(Math.trunc(Math.abs(v))).length}桁)`;
  if (typeof v === "string") return /^[a-z_]{1,40}$/.test(v) ? `"${v}"` : `string(${v.length})`;
  if (v === null || typeof v === "boolean") return String(v);
  return typeof v;
}

const options: Options = {
  cwd,
  env,
  maxTurns: 1,
  ...(a["no-setting-sources"] ? { settingSources: [] } : {}),
};
log(`settingSources: ${a["no-setting-sources"] ? "[]" : "省略（既定）"}`);

// 入れ子の形を 1 行で出す（値は shape で桁・長さだけ）。
function shapeDeep(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(shapeDeep).join(", ")}]`;
  if (v && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${k}: ${shapeDeep(x)}`).join(", ")}}`;
  return shape(v);
}

async function statusLine(): Promise<string> {
  const st = await q.mcpServerStatus();
  return st.map((s) => `${s.name}=${s.status}(${(s as { scope?: string }).scope ?? "-"})`).join(" ");
}

// --wait-sec のときは発言を後から送る（streaming input）。送るまで mcpServerStatus を見る。
const waitSec = a["wait-sec"] ? Number(a["wait-sec"]) : undefined;
const prompt = a.prompt;
let resultSeen: () => void = () => {};
const done = new Promise<void>((r) => (resultSeen = r));
async function* messages() {
  let last = "";
  for (let t = 0; t <= (waitSec ?? 0); t += 2) {
    try {
      const line = await statusLine();
      if (line !== last) log(`待ち ${t}s: mcpServerStatus: ${line}`);
      last = line;
    } catch (e) {
      log(`待ち ${t}s: mcpServerStatus が投げた: ${(e as Error).message.split("\n")[0]}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  log("発言を送る");
  yield { type: "user" as const, message: { role: "user" as const, content: prompt }, parent_tool_use_id: null };
  await done;
}

const seen = new Map<string, number>();
const q = query({ prompt: waitSec !== undefined ? messages() : prompt, options });
try {
  for await (const m of q) {
    const key = "subtype" in m && typeof m.subtype === "string" ? `${m.type}/${m.subtype}` : m.type;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (m.type === "system" && m.subtype === "init") {
      log(`init: apiKeySource=${m.apiKeySource} claude=${m.claude_code_version} 道具=${m.tools.length} 個`);
      const mcpTools = m.tools.filter((t) => t.startsWith("mcp__"));
      const byServer = new Map<string, string[]>();
      for (const t of mcpTools) {
        const [, server, ...rest] = t.split("__");
        byServer.set(server, [...(byServer.get(server) ?? []), rest.join("__")]);
      }
      log(`init: mcp__ の道具=${mcpTools.length} 個`);
      for (const [server, tools] of byServer) log(`  tools mcp__${server}__*: ${tools.join(", ")}`);
      log(`init: mcp_servers=${m.mcp_servers.length} 個`);
      for (const s of m.mcp_servers) log(`  mcp_servers: name=${s.name} status=${s.status} source=${s.source ?? "-"}`);
      // 試しの中だけで使う。型のコメントで「頼るな」とされている口。resets_at（ISO）を resetsAt と突き合わせる。
      try {
        const st = await q.mcpServerStatus();
        for (const s of st) log(`  mcpServerStatus: name=${s.name} status=${s.status} scope=${(s as { scope?: string }).scope ?? "-"}`);
      } catch (e) {
        log(`mcpServerStatus が投げた: ${(e as Error).message.split("\n")[0]}`);
      }
      try {
        const u = await q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
        log(`usage: rate_limits_available=${u.rate_limits_available} subscription_type=${u.subscription_type ?? "-"}`);
        for (const [k, w] of Object.entries(u.rate_limits ?? {})) {
          if (w && typeof w === "object" && "resets_at" in w) {
            const r = (w as { resets_at: string | null }).resets_at;
            log(`  usage.rate_limits.${k}: resets_at=${r ?? "-"}（秒にすると ${r ? Date.parse(r) / 1000 : "-"}）`);
          } else if (k !== "limits") log(`  usage.rate_limits.${k}: ${shape(w)}`);
        }
      } catch (e) {
        log(`usage が投げた: ${(e as Error).message.split("\n")[0]}`);
      }
    } else if (m.type === "assistant") {
      for (const c of m.message.content) {
        if (c.type === "text") log(`assistant: ${c.text.slice(0, 200).replace(/\n/g, " ")}`);
        else if (c.type === "tool_use") log(`assistant: tool_use ${c.name}`);
      }
      if (m.error) log(`assistant: error=${m.error}`);
    } else if (m.type === "result") {
      log(`result: subtype=${m.subtype} is_error=${m.is_error} num_turns=${m.num_turns} terminal_reason=${m.terminal_reason ?? "-"}`);
      if (waitSec !== undefined) {
        try {
          log(`result の後: mcpServerStatus: ${await statusLine()}`);
        } catch (e) {
          log(`result の後: mcpServerStatus が投げた: ${(e as Error).message.split("\n")[0]}`);
        }
        resultSeen();
      }
    } else if (m.type === "rate_limit_event") {
      const i = m.rate_limit_info as Record<string, unknown>;
      log(`rate_limit_event: ${Object.entries(i).map(([k, v]) => `${k}=${shape(v)}`).join(" ")}`);
      // resetsAt は値も出す（日時は個人の情報ではない。usage の resets_at と突き合わせる）
      if (i.unifiedWindows !== undefined) log(`  unifiedWindows=${shapeDeep(i.unifiedWindows)}`);
      if (typeof i.resetsAt === "number") log(`  resetsAt=${i.resetsAt} → 秒として ${new Date(i.resetsAt * 1000).toISOString()}`);
    } else if (m.type === "system" && m.subtype === "api_retry") {
      log(`api_retry: error=${m.error} status=${m.error_status ?? "-"} attempt=${m.attempt}/${m.max_retries}`);
    }
  }
} catch (e) {
  log(`query が投げた: ${(e as Error).message.split("\n")[0]}`);
}
log(`流れたメッセージ: ${[...seen].map(([k, n]) => `${k}×${n}`).join(", ")}`);
