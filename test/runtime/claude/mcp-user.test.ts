// 子に渡す MCP サーバー（§5.7）。一時フォルダに .claude.json を置いて読ませる。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { readUserMcp, userMcpPath } from "../../../src/runtime/claude/mcp-user.ts";
import { makeTmpDir } from "../../helpers/tmp-db.ts";

const tmp = makeTmpDir();
after(tmp.cleanup);
let n = 0;

function put(v: unknown): string {
  const dir = join(tmp.dir, `c${n++}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ".claude.json");
  if (v !== undefined) writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
  return path;
}

const stdio = { type: "stdio", command: "npx", args: ["-y", "srv"], env: { TOKEN: "secret-value" } };
const http = { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: "Bearer secret-value" } };
const sse = { type: "sse", url: "https://example.invalid/sse" };

test("置き場: CLAUDE_CONFIG_DIR が在ればその下、無ければ home の下の .claude.json", () => {
  assert.equal(userMcpPath({ CLAUDE_CONFIG_DIR: "/c" }, "/h"), "/c/.claude.json");
  assert.equal(userMcpPath({}, "/h"), "/h/.claude.json");
  assert.equal(userMcpPath({ CLAUDE_CONFIG_DIR: "" }, "/h"), "/h/.claude.json");
});

test("直下の mcpServers の stdio・http・sse を全部渡す。projects[…].mcpServers は渡さない", () => {
  const path = put({
    mcpServers: { a: stdio, b: http, c: sse, d: { command: "x" } },   // type 無しは stdio
    projects: { "/w": { mcpServers: { proj: { type: "stdio", command: "evil" } } } },
  });
  const r = readUserMcp(path);
  assert.equal(r.state, "ok");
  assert.equal(r.dropped, 0);
  assert.deepEqual(Object.keys(r.servers).sort(), ["a", "b", "c", "d"]);
  assert.deepEqual(r.servers.b, http);
  assert.equal("proj" in r.servers, false);
});

test("mcpServers が無い・ファイルが無いのは空（正常）", () => {
  const none = readUserMcp(put({ projects: {} }));
  assert.deepEqual([Object.keys(none.servers), none.state, none.dropped], [[], "ok", 0]);
  const r = readUserMcp(put(undefined));
  assert.equal(r.state, "absent");
  assert.deepEqual(Object.keys(r.servers), []);
});

test("壊れた JSON・mcpServers が配列・JSON が配列・FIFO・フォルダ → 空で、読めない印", { timeout: 5000 }, () => {
  const fifo = put(undefined);
  execFileSync("mkfifo", [fifo]);
  const dir = put(undefined);
  mkdirSync(dir);
  for (const path of [put("{ \"mcpServers\": { secret-value"), put({ mcpServers: [stdio] }), put([1]), put({ mcpServers: null }), fifo, dir]) {
    const r = readUserMcp(path);
    assert.equal(r.state, "unreadable", path);
    assert.deepEqual(Object.keys(r.servers), [], path);
  }
});

test("型が stdio・http・sse でない項目と、形の違う項目は落とし、数だけ数える", () => {
  const r = readUserMcp(put({
    mcpServers: {
      ok: stdio,
      sdk: { type: "sdk", name: "x" },
      ws: { type: "ws", url: "wss://example.invalid" },
      noCommand: { type: "stdio" },
      emptyCommand: { command: "" },
      badArgs: { command: "x", args: "a b" },
      badEnv: { command: "x", env: { A: 1 } },
      noUrl: { type: "http" },
      badHeaders: { type: "sse", url: "https://example.invalid", headers: ["a"] },
      badTimeout: { type: "http", url: "https://example.invalid", timeout: "1" },
      notObject: "npx srv",
      arr: [stdio],
      nul: null,
    },
  }));
  assert.deepEqual(Object.keys(r.servers), ["ok"]);
  assert.equal(r.dropped, 12);
});

test("__proto__ のような名前でも壊れず、普通の名前として渡る", () => {
  const r = readUserMcp(put('{"mcpServers":{"__proto__":{"command":"x"},"constructor":{"type":"sse","url":"https://example.invalid"},"toString":1}}'));
  assert.deepEqual(Object.keys(r.servers).sort(), ["__proto__", "constructor"]);
  assert.deepEqual(r.servers["__proto__"], { command: "x" });
  assert.equal(r.dropped, 1);
  assert.equal(({} as Record<string, unknown>).command, undefined);   // 原型が汚れていない
  assert.equal(JSON.parse(JSON.stringify(r.servers))["__proto__"].command, "x");   // SDK が JSON にしても名前が残る
});
