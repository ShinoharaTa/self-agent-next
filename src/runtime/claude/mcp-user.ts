// 子に渡す MCP サーバー（docs/design/m1-core.md §5.7。issue #43）。
// アダプタは常に strictMcpConfig: true で起こすので、起きるのはここで渡した物だけ（プロジェクトの .mcp.json・local 範囲・プラグイン・エージェント定義の物は起きない）。
// 渡すのは ${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json の直下の mcpServers（user 範囲）だけ。projects[…] と cwd の下は読まない。
// ファイルが無い・読めない・JSON でない・形が違う → 空で起こす（断らない）。中身（env・headers・URL・命令の引数）は文に入れない。
// 読めない・一部を落とした時は、理由の種類と数だけの notice の Event にする（#50。行と知らせは core が出す）。
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { Event, McpDegraded } from "../types.ts";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readSmallWhy } from "./settings-guard.ts";

// .claude.json は projects の履歴で大きくなるので、settings の 1MiB より大きく取る
export const MAX_BYTES = 16 * 1024 * 1024;
export const MAX_SERVERS = 64;
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
// claude 自身が書いている最中に読んで JSON が壊れていたら、この間を空けて 1 回だけ読み直す
const RETRY_MS = 50;

export type Unreadable = "too-big" | "not-json" | "not-file" | "unreadable";
export type UserMcp = {
  servers: Record<string, McpServerConfig>;   // 名前 → 設定（原型の無い入れ物）
  state: "ok" | "absent" | Unreadable;         // too-big・not-json（mcpServers がオブジェクトでないのを含む）・not-file・unreadable は空で起こす
  dropped: number;                             // 名前・型・形が違う・数の上限を超えて落とした項目の数
  droppedBy: Record<Dropped, number>;          // 上の内訳（名前が決まりに合わない → 型・形が違う → 数の上限、の順に 1 つへ数える）
};
type Dropped = Extract<McpDegraded, "bad-name" | "bad-shape" | "too-many">;

// 相対の CLAUDE_CONFIG_DIR は使わず、home に倒す（cwd の下を読まない）
export function userMcpPath(parentEnv: Record<string, string | undefined>, home: string = homedir()): string {
  const dir = parentEnv.CLAUDE_CONFIG_DIR;
  return join(dir && isAbsolute(dir) ? dir : home, ".claude.json");
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringMap = (v: unknown): boolean => isRecord(v) && Object.values(v).every((x) => typeof x === "string");
const optional = (o: Record<string, unknown>, key: string, ok: (v: unknown) => boolean): boolean => !Object.hasOwn(o, key) || ok(o[key]);
function isWebUrl(v: unknown): boolean {
  if (typeof v !== "string") return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

// stdio（type 無しも stdio）・http・sse で、要る項目と知っている項目の型が合う物だけ。知らない項目（oauth など）はそのまま渡す。
function valid(v: unknown): v is McpServerConfig {
  if (!isRecord(v)) return false;
  const common = optional(v, "timeout", (x) => typeof x === "number") && optional(v, "alwaysLoad", (x) => typeof x === "boolean");
  if (v.type === undefined || v.type === "stdio") {
    return typeof v.command === "string" && v.command !== "" && optional(v, "args", isStrings) && optional(v, "env", isStringMap) && common;
  }
  if (v.type === "http" || v.type === "sse") return isWebUrl(v.url) && optional(v, "headers", isStringMap) && common;
  return false;
}

type Parsed = { top: unknown } | { why: Unreadable } | "absent";

function readOnce(path: string): Parsed {
  const r = readSmallWhy(path, MAX_BYTES);
  if (r === "absent") return "absent";
  if (r.why !== undefined) return { why: r.why };
  try {
    return { top: JSON.parse(r.text.replace(/^﻿/, "")) };
  } catch {
    return { why: "not-json" };
  }
}

export async function readUserMcp(path: string): Promise<UserMcp> {
  const servers: Record<string, McpServerConfig> = Object.create(null);
  const droppedBy: Record<Dropped, number> = { "bad-name": 0, "bad-shape": 0, "too-many": 0 };
  const empty = (state: UserMcp["state"]): UserMcp => ({ servers, state, dropped: 0, droppedBy });
  let r = readOnce(path);
  if (typeof r === "object" && "why" in r && r.why === "not-json") {
    await sleep(RETRY_MS);
    r = readOnce(path);
  }
  if (r === "absent") return empty("absent");
  if ("why" in r) return empty(r.why);
  const top = r.top;
  if (!isRecord(top)) return empty("not-json");
  if (!Object.hasOwn(top, "mcpServers")) return empty("ok");
  const list = top.mcpServers;
  if (!isRecord(list)) return empty("not-json");
  let dropped = 0;
  let kept = 0;
  for (const name of Object.keys(list)) {
    const v = list[name];
    const why: Dropped | null = !NAME.test(name) ? "bad-name" : !valid(v) ? "bad-shape" : kept >= MAX_SERVERS ? "too-many" : null;
    if (why === null) {
      servers[name] = v as McpServerConfig;
      kept++;
    } else {
      droppedBy[why]++;
      dropped++;
    }
  }
  return { servers, state: "ok", dropped, droppedBy };
}

// 読めない → 理由 1 つ（count は 0）。一部を落とした → 落とした理由ごとに 1 つ（count は数）。無い・正常 → 無し。名前・値は載せない
export function mcpNotices(m: UserMcp): Extract<Event, { type: "notice" }>[] {
  if (m.state === "absent") return [];
  if (m.state !== "ok") return [{ type: "notice", kind: "mcp_degraded", reason: m.state, count: 0 }];
  return (Object.keys(m.droppedBy) as Dropped[]).filter((k) => m.droppedBy[k] > 0)
    .map((reason) => ({ type: "notice", kind: "mcp_degraded", reason, count: m.droppedBy[reason] }));
}
