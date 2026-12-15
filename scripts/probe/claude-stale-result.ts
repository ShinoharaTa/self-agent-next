// #51 の再現の捨ての試し（前のターンが裏の仕事を残したまま止まり、次のターンを resume した時に何が届くか）。本体のコードからは使わない。結果は docs/research/m0-results.md の #51。
// アダプタと同じ起こし方（childEnv・disableAllHooks・initialize・strictMcpConfig・scope の中で起こす）で 2 ターン回す。canUseTool は全部 allow。
//   ターン A: 「Bash で sleep 120 を実行して」。最初の result で読むのを止め、アダプタと同じく scope ごと止める（--stopA close なら query を閉じるだけ）
//   --gap 秒 待つ
//   ターン B: A の会話を resume して「Bash で mkdir x を実行して」。result が 2 つ来るか、--waitB 秒経つまで読む（アダプタは最初の result で止まる）
//   node scripts/probe/claude-stale-result.ts --cwd DIR [--gap 0] [--stopA scope|close|wait] [--waitB 90]
//   --via adapter: 同じ 2 ターンを本物の ClaudeRuntime と SystemdScopes で回し、出た Event と記録の行を出す（直した後の確かめ）
// 届いた物は型と主な項目だけ出す（会話の中身は result の先頭 80 字だけ）。session id は頭の 8 文字だけ。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { scopeCommand, SystemdScopes } from "../../src/os/scope.ts";
import { APPEND, ClaudeRuntime } from "../../src/runtime/claude/adapter.ts";
import type { Event, TurnSpec } from "../../src/runtime/types.ts";
import { childEnv, scrubKeys } from "../../src/runtime/claude/env.ts";

const { values: a } = parseArgs({ options: { cwd: { type: "string" }, via: { type: "string" }, gap: { type: "string" }, stopA: { type: "string" }, waitB: { type: "string" } } });
if (!a.cwd) throw new Error("--cwd が要る");
const cwd = a.cwd;
const gap = Number(a.gap ?? "0");
const stopA = a.stopA ?? "scope";
const waitB = Number(a.waitB ?? "90");
const t0 = Date.now();
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
const mask = (s: string | undefined) => (s ? `${s.slice(0, 8)}…` : "-");
const scopes = new SystemdScopes();
const stamp = Date.now().toString(36);

function options(unit: string, abort: AbortController, resume?: string): Options {
  const env = childEnv(process.env, { SAN_TURN: unit });
  return {
    cwd, env, abortController: abort,
    permissionMode: "default",
    settings: { disableAllHooks: true, env: {} },
    settingsDelivery: "initialize",
    systemPrompt: { type: "preset", preset: "claude_code", append: APPEND },
    canUseTool: async (name, input) => {
      log(`  canUseTool: ${name} ${String((input as { command?: unknown }).command ?? "").slice(0, 40)}`);
      return { behavior: "allow", updatedInput: input };
    },
    spawnClaudeCodeProcess: (o) => {
      const c = scopeCommand(unit, { memoryMax: "2G", tasksMax: 256 }, o.command, o.args);
      return spawnIt(c.command, c.args, o.cwd, scrubKeys(o.env), o.signal);
    },
    ...(resume ? { resume } : {}),
    mcpServers: {},
    strictMcpConfig: true,
  };
}

const spawnIt = (command: string, args: string[], wd: string | undefined, env: Record<string, string>, signal: AbortSignal) =>
  spawn(command, args, { cwd: wd, env, signal, stdio: ["pipe", "pipe", "inherit"] });

function describe(m: SDKMessage, first: string | undefined): string {
  const o = m as Record<string, unknown>;
  const parts = [`type=${m.type}`];
  if (typeof o.subtype === "string") parts.push(`subtype=${o.subtype}`);
  if (o.session_id && first && o.session_id !== first) parts.push(`session=変わった(${mask(String(o.session_id))})`);
  if (m.type === "result") {
    parts.push(`num_turns=${m.num_turns}`, `duration_ms=${m.duration_ms}`, `is_error=${m.is_error}`);
    for (const k of ["result_index", "queued_turn_count", "stop_reason", "terminal_reason", "resume_reason"]) if (o[k] !== undefined) parts.push(`${k}=${String(o[k])}`);
    if (o.origin) parts.push(`origin=${JSON.stringify(o.origin)}`);
    parts.push(`user_message_uuid=${o.user_message_uuid ? "在る" : "無い"}`);
    if ("result" in m) parts.push(`result=${JSON.stringify(String(m.result).slice(0, 80))}`);
  } else if (m.type === "assistant") {
    parts.push(`content=${m.message.content.map((c) => c.type + (c.type === "tool_use" ? `:${c.name}` : "")).join(",")}`, `parent=${m.parent_tool_use_id ? "在る" : "null"}`);
  } else if (m.type === "user") {
    const c = m.message.content;
    parts.push(`content=${Array.isArray(c) ? c.map((x) => x.type).join(",") : `text(${String(c).slice(0, 20).replace(/\s+/g, " ")})`}`);
    for (const k of ["isReplay", "isSynthetic"]) if (o[k] !== undefined) parts.push(`${k}=${String(o[k])}`);
    if (o.origin) parts.push(`origin=${JSON.stringify(o.origin)}`);
  } else if (m.type === "system") {
    for (const k of ["task_id", "status"]) if (o[k] !== undefined) parts.push(`${k}=${String(o[k]).slice(0, 20)}`);
  }
  return parts.join(" ");
}

// 1 ターンを読む。results 個の result が来るか、limitMs 経つまで。
async function turn(label: string, prompt: string, unit: string, resume: string | undefined, results: number, limitMs: number): Promise<string | undefined> {
  const abort = new AbortController();
  const q = query({ prompt, options: options(unit, abort, resume) });
  let first: string | undefined;
  let seen = 0;
  const timer = setTimeout(() => {
    log(`${label}: ${limitMs / 1000} 秒で打ち切る`);
    abort.abort();
  }, limitMs);
  try {
    for await (const m of q) {
      first ??= (m as { session_id?: string }).session_id;
      log(`${label}: ${describe(m, first)}`);
      if (m.type === "result" && ++seen >= results) break;
    }
  } catch (e) {
    log(`${label}: query が投げた: ${(e as Error).message.split("\n")[0]?.slice(0, 120)}`);
  } finally {
    clearTimeout(timer);
  }
  log(`${label}: session=${mask(first)}`);
  if (label === "A" && stopA === "close") q.close();
  else if (label === "A" && stopA === "wait") {
    log("A: 子を止めずに 130 秒待ってから scope を止める");
    await new Promise((r) => setTimeout(r, 130_000));
    await scopes.stop(unit);
  } else await scopes.stop(unit);
  return first;
}

if (a.via === "adapter") {
  const rt = new ClaudeRuntime({ scopes, limits: { memoryMax: "2G", tasksMax: 256 }, log: (l) => log(`  log: ${l}`) });
  const run = async (label: string, prompt: string, conversationId: string | null): Promise<string | null> => {
    const spec: TurnSpec = {
      turnId: `t${label}`, sessionId: "s", cwd, model: null, effort: null, conversationId, prompt, env: { SAN_TURN: label },
      unit: `san-probe51-${stamp}-v${label.toLowerCase()}.scope`, forceAsk: () => false,
    };
    let sid: string | null = null;
    for await (const e of rt.run(spec) as AsyncIterable<Event>) {
      if (e.type === "started") sid = e.conversationId;
      if (e.type === "permission_request") rt.answer(spec.turnId, { requestId: e.requestId, behavior: "allow" });
      const brief = e.type === "text" ? `text(${e.text.length} 字)` : e.type === "result" ? `result modelCalls=${e.usage.modelCalls} durationMs=${e.usage.durationMs}`
        : e.type === "error" ? `error kind=${e.kind} ${e.message.slice(0, 60)}` : e.type === "tool" ? `tool ${e.name} ${e.summary.slice(0, 30)} ok=${e.ok}` : e.type;
      log(`${label}: ${brief}`);
    }
    return sid;
  };
  const sid = await run("A", "Bash で sleep 120 を実行して。", null);
  if (gap) await new Promise((r) => setTimeout(r, gap * 1000));
  await run("B", "Bash で mkdir x を実行して。", sid);
  log(`x は ${existsSync(join(cwd, "x")) ? "在る" : "無い"}`);
  process.exit(0);
}

const sid = await turn("A", "Bash で sleep 120 を実行して。", `san-probe51-${stamp}-a.scope`, undefined, 1, 180_000);
if (!sid) throw new Error("A の session が分からない");
if (gap) {
  log(`${gap} 秒待つ`);
  await new Promise((r) => setTimeout(r, gap * 1000));
}
await turn("B", "Bash で mkdir x を実行して。", `san-probe51-${stamp}-b.scope`, sid, 2, waitB * 1000);
