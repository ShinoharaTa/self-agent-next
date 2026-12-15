// 子に渡す MCP サーバー（docs/design/m1-core.md §5.7。issue #43）。
// アダプタは常に strictMcpConfig: true で起こすので、起きるのはここで渡した物だけ（プロジェクトの .mcp.json・local 範囲・プラグイン・エージェント定義の物は起きない）。
// 渡すのは ${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json の直下の mcpServers（user 範囲）だけ。projects[…] と cwd の下は読まない。
// ファイルが無い・読めない・JSON でない・形が違う → 空で起こす（断らない）。中身（env・headers・URL・命令の引数）は文に入れない。
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import { readSmall } from "./settings-guard.ts";

export type UserMcp = {
  servers: Record<string, McpServerConfig>;   // 名前 → 設定（__proto__ などの名前も普通の鍵として持つ）
  state: "ok" | "absent" | "unreadable";      // unreadable = 読めない・JSON でない・mcpServers がオブジェクトでない
  dropped: number;                            // 型・形が違って落とした項目の数
};

export function userMcpPath(parentEnv: Record<string, string | undefined>, home: string = homedir()): string {
  return join(parentEnv.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string");
const isStringMap = (v: unknown): boolean => isRecord(v) && Object.values(v).every((x) => typeof x === "string");
const optional = (o: Record<string, unknown>, key: string, ok: (v: unknown) => boolean): boolean => !Object.hasOwn(o, key) || ok(o[key]);

// stdio（type 無しも stdio）・http・sse で、要る項目と知っている項目の型が合う物だけ。知らない項目（oauth など）はそのまま渡す。
function valid(v: unknown): v is McpServerConfig {
  if (!isRecord(v)) return false;
  const common = optional(v, "timeout", (x) => typeof x === "number") && optional(v, "alwaysLoad", (x) => typeof x === "boolean");
  if (v.type === undefined || v.type === "stdio") {
    return typeof v.command === "string" && v.command !== "" && optional(v, "args", isStrings) && optional(v, "env", isStringMap) && common;
  }
  if (v.type === "http" || v.type === "sse") {
    return typeof v.url === "string" && v.url !== "" && optional(v, "headers", isStringMap) && common;
  }
  return false;
}

export function readUserMcp(path: string): UserMcp {
  const servers: Record<string, McpServerConfig> = Object.create(null);
  const text = readSmall(path);
  if (text === "absent") return { servers, state: "absent", dropped: 0 };
  if (text === null) return { servers, state: "unreadable", dropped: 0 };
  let top: unknown;
  try {
    top = JSON.parse(text);
  } catch {
    return { servers, state: "unreadable", dropped: 0 };
  }
  if (!isRecord(top)) return { servers, state: "unreadable", dropped: 0 };
  if (!Object.hasOwn(top, "mcpServers")) return { servers, state: "ok", dropped: 0 };
  const list = top.mcpServers;
  if (!isRecord(list)) return { servers, state: "unreadable", dropped: 0 };
  let dropped = 0;
  for (const name of Object.keys(list)) {
    const v = list[name];
    if (name !== "" && valid(v)) servers[name] = v;
    else dropped++;
  }
  return { servers, state: "ok", dropped };
}
