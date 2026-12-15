// #38 の最初の確認の捨ての試し（設定ファイルの env が子に入る経路）。本体のコードからは使わない。結果は docs/research/m0-results.md。
// cwd の一時フォルダに .claude/settings.json を書き、アダプタと同じ起こし方（childEnv・disableAllHooks・initialize）で 1 ターン回す。
//   node scripts/probe/claude-settings-env.ts --cwd DIR --mode base|m2a|m1m2b
//   base : project の env に SAN_PROBE。flag の env 無し。`printenv | cut -d= -f1` で名前だけ見る（M1 の対照と M3）
//   m2a  : project の env に閉じたポートの ANTHROPIC_BASE_URL。flag の env 無し（失敗する見込み）
//   m1m2b: project の env に SAN_PROBE と ANTHROPIC_BASE_URL。flag の env で両方と認証・行き先の名前を戻す（M1 と M2 の戻した側）
//   proxy0: project の env に閉じたポートの HTTPS_PROXY。flag の env 無し（効くかの対照）
//   proxy : 同じ project に、settings-guard.ts の戻しの表（レビュー後の形）をそのまま flag の env に入れる
//   wt    : --cwd は git の worktree。本体の根の .claude/settings.local.json に SAN_PROBE を置き（呼ぶ側が用意）、flag の env 無しで printenv SAN_PROBE
// 値は出さない（SAN_PROBE は自分で置いた目印なので出す）。user の設定は読むだけで、env の鍵の名前の有無だけを見る。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { childEnv } from "../../src/runtime/claude/env.ts";
import { guardSettingsEnv, settingsFiles } from "../../src/runtime/claude/settings-guard.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, mode: { type: "string" } } });
if (!a.cwd || !a.mode || !["base", "m2a", "m1m2b", "proxy0", "proxy", "wt"].includes(a.mode)) throw new Error("--cwd と --mode base|m2a|m1m2b|proxy0|proxy|wt が要る");
const cwd = a.cwd;
const mode = a.mode;
const t0 = Date.now();
const log = (msg: string) => console.log(`[${mode} +${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const ROUTE = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_OAUTH_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
  "PATH", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH"];

const projectEnv: Record<string, string> = mode === "base" ? { SAN_PROBE: "project" } : mode === "m2a" ? { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" }
  : mode === "m1m2b" ? { SAN_PROBE: "project", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } : mode === "wt" ? {} : { HTTPS_PROXY: "http://127.0.0.1:9" };
if (mode !== "wt") {
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify({ env: projectEnv }, null, 2));
}

const env = childEnv(process.env, { SAN_TURN: `probe-${mode}` });
const flagEnv: Record<string, string> = {};
if (mode === "m1m2b") {
  for (const k of [...ROUTE, "SAN_PROBE"]) flagEnv[k] = env[k] ?? "";
}
if (mode === "proxy") {
  const g = guardSettingsEnv(settingsFiles(cwd, process.env), env, []);
  if (!g.ok) throw new Error(g.message);
  Object.assign(flagEnv, g.env);
}
log(`project の env の名前: ${Object.keys(projectEnv).join(",")}。flag の env の名前の数: ${Object.keys(flagEnv).length}`);

// user の設定の env の鍵の名前（値は読まない）
let userEnvNames: string[] = [];
try {
  const s = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json"), "utf8")) as { env?: Record<string, unknown> };
  userEnvNames = Object.keys(s.env ?? {});
} catch {}
log(`user の設定の env の名前の数: ${userEnvNames.length}`);

const abort = new AbortController();
const timer = setTimeout(() => abort.abort(), 120_000);
const prompt = mode === "base"
  ? "Bash ツールで `printenv | cut -d= -f1 | sort` を実行してください。返事は「済」の 1 語だけ。"
  : "Bash ツールで `printenv SAN_PROBE; echo rc=$?` を実行してください。返事は「済」の 1 語だけ。";
const options: Options = {
  cwd, env, abortController: abort,
  permissionMode: "default",
  settings: { disableAllHooks: true, ...(Object.keys(flagEnv).length ? { env: flagEnv } : {}) },
  settingsDelivery: "initialize",
  canUseTool: async (name, input) => {
    log(`canUseTool: ${name} ${String((input as { command?: unknown }).command ?? "").slice(0, 60)}`);
    return name === "Bash" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Bash だけ" };
  },
};

try {
  for await (const m of query({ prompt, options })) {
    if (m.type === "system" && m.subtype === "init") log(`init: apiKeySource=${m.apiKeySource}`);
    else if (m.type === "system" && m.subtype === "api_retry") log(`api_retry: ${JSON.stringify(m).slice(0, 160)}`);
    else if (m.type === "user" && Array.isArray(m.message.content)) {
      for (const c of m.message.content) {
        if (c.type !== "tool_result") continue;
        const out = typeof c.content === "string" ? c.content : JSON.stringify(c.content);
        if (mode === "base") {
          const names = new Set(out.split(/\\n|\n/).map((x) => x.trim()));
          log(`printenv: SAN_PROBE ${names.has("SAN_PROBE") ? "在る" : "無い"}・SAN_TURN ${names.has("SAN_TURN") ? "在る" : "無い"}`);
          log(`printenv: user の env の名前 ${userEnvNames.length} 個のうち子に在る物 ${userEnvNames.filter((n) => names.has(n)).length} 個（${userEnvNames.map((n, i) => `#${i + 1}=${names.has(n) ? "在る" : "無い"}`).join(" ")}）`);
          log(`printenv: ANTHROPIC_BASE_URL ${names.has("ANTHROPIC_BASE_URL") ? "在る" : "無い"}`);
        } else log(`tool_result: ${JSON.stringify(out.slice(0, 80))}`);
      }
    } else if (m.type === "assistant") {
      if (m.error) log(`assistant error=${m.error}`);
    } else if (m.type === "result") {
      log(`result: subtype=${m.subtype} is_error=${m.is_error} num_turns=${m.num_turns} ${m.is_error && "result" in m ? String(m.result).slice(0, 120) : ""}`);
    }
  }
} catch (e) {
  log(`query が投げた: ${(e as Error).message.split("\n")[0]?.slice(0, 160)}`);
} finally {
  clearTimeout(timer);
}
