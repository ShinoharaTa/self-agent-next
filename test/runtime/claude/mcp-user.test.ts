// 子に渡す MCP サーバー（§5.7）。一時フォルダに .claude.json を置いて読ませる。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_SERVERS, mcpNotices, readUserMcp, userMcpPath } from "../../../src/runtime/claude/mcp-user.ts";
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

test("置き場: CLAUDE_CONFIG_DIR が在ればその下、無ければ home の下の .claude.json", async () => {
  assert.equal(userMcpPath({ CLAUDE_CONFIG_DIR: "/c" }, "/h"), "/c/.claude.json");
  assert.equal(userMcpPath({}, "/h"), "/h/.claude.json");
  assert.equal(userMcpPath({ CLAUDE_CONFIG_DIR: "" }, "/h"), "/h/.claude.json");
  assert.equal(userMcpPath({ CLAUDE_CONFIG_DIR: "rel/dir" }, "/h"), "/h/.claude.json");   // 相対は使わない
});

test("直下の mcpServers の stdio・http・sse を全部渡す。projects[…].mcpServers は渡さない", async () => {
  const path = put({
    mcpServers: { a: stdio, b: http, c: sse, d: { command: "x" } },   // type 無しは stdio
    projects: { "/w": { mcpServers: { proj: { type: "stdio", command: "evil" } } } },
  });
  const r = await readUserMcp(path);
  assert.equal(r.state, "ok");
  assert.equal(r.dropped, 0);
  assert.deepEqual(Object.keys(r.servers).sort(), ["a", "b", "c", "d"]);
  assert.deepEqual(r.servers.b, http);
  assert.equal("proj" in r.servers, false);
});

test("mcpServers が無い・ファイルが無いのは空（正常）", async () => {
  const none = await readUserMcp(put({ projects: {} }));
  assert.deepEqual([Object.keys(none.servers), none.state, none.dropped], [[], "ok", 0]);
  const r = await readUserMcp(put(undefined));
  assert.equal(r.state, "absent");
  assert.deepEqual(Object.keys(r.servers), []);
});

test("壊れた JSON・mcpServers が配列・JSON が配列・FIFO・フォルダ・16MiB 超 → 空で、理由の印", { timeout: 5000 }, async () => {
  const fifo = put(undefined);
  execFileSync("mkfifo", [fifo]);
  const dir = put(undefined);
  mkdirSync(dir);
  const big = put(undefined);
  writeFileSync(big, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
  const cases: [string, string][] = [
    [put("{ \"mcpServers\": { secret-value"), "not-json"], [put({ mcpServers: [stdio] }), "not-json"], [put([1]), "not-json"],
    [put({ mcpServers: null }), "not-json"], [fifo, "not-file"], [dir, "not-file"], [big, "too-big"],
  ];
  for (const [path, why] of cases) {
    const r = await readUserMcp(path);
    assert.equal(r.state, why, path);
    assert.deepEqual(Object.keys(r.servers), [], path);
    assert.equal(Object.getPrototypeOf(r.servers), null);
  }
});

test("1MiB を超えても 16MiB までは読む。頭の BOM は取り除く", async () => {
  const path = put(undefined);
  writeFileSync(path, "\uFEFF" + JSON.stringify({ mcpServers: { a: stdio }, pad: "x".repeat(2 * 1024 * 1024) }));
  const r = await readUserMcp(path);
  assert.equal(r.state, "ok");
  assert.deepEqual(Object.keys(r.servers), ["a"]);
});

test("JSON が壊れていたら 50ms 空けて 1 回だけ読み直す（書いている最中に当たった時）", async () => {
  const path = put("{\"mcpServers\":{\"a\":");
  const fix = setTimeout(() => writeFileSync(path, JSON.stringify({ mcpServers: { a: stdio } })), 10);
  const r = await readUserMcp(path);
  clearTimeout(fix);
  assert.equal(r.state, "ok");
  assert.deepEqual(Object.keys(r.servers), ["a"]);
});

test("型が stdio・http・sse でない項目と、形の違う項目は落とし、数だけ数える", async () => {
  const r = await readUserMcp(put({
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
      fileUrl: { type: "http", url: "file:///etc/passwd" },
      wsUrl: { type: "sse", url: "ws://example.invalid" },
      notUrl: { type: "http", url: "example.invalid/mcp" },
      "bad name": stdio,
      "a.b": stdio,
      ["x".repeat(65)]: stdio,
      notObject: "npx srv",
      arr: [stdio],
      nul: null,
    },
  }));
  assert.deepEqual(Object.keys(r.servers), ["ok"]);
  assert.equal(r.dropped, 18);
  assert.deepEqual(r.droppedBy, { "bad-name": 3, "bad-shape": 15, "too-many": 0 });
});

test(`項目は ${MAX_SERVERS} 個まで。超えた分は落として数える`, async () => {
  const many: Record<string, unknown> = {};
  for (let i = 0; i < MAX_SERVERS + 3; i++) many[`s${i}`] = { command: "x" };
  const r = await readUserMcp(put({ mcpServers: many }));
  assert.equal(Object.keys(r.servers).length, MAX_SERVERS);
  assert.equal(r.dropped, 3);
  assert.deepEqual(r.droppedBy, { "bad-name": 0, "bad-shape": 0, "too-many": 3 });
});

test("__proto__ のような名前でも壊れず普通の名前として渡る。入れ物は原型を持たない", async () => {
  const r = await readUserMcp(put('{"mcpServers":{"__proto__":{"command":"x"},"constructor":{"type":"sse","url":"https://example.invalid"},"toString":1}}'));
  assert.deepEqual(Object.keys(r.servers).sort(), ["__proto__", "constructor"]);
  assert.deepEqual(r.servers["__proto__"], { command: "x" });
  assert.equal(Object.getPrototypeOf(r.servers), null);
  assert.equal(r.dropped, 1);
  assert.equal(JSON.parse(JSON.stringify(r.servers))["__proto__"].command, "x");   // SDK が JSON にしても名前が残る
  assert.equal(({} as Record<string, unknown>).command, undefined);   // 原型が汚れていない
});

test("notice: 正常・無い → 無し。読めない → 理由 1 つで数は 0。一部を落とした → 理由ごとに数。名前・値は載せない", async () => {
  assert.deepEqual(mcpNotices(await readUserMcp(put({ mcpServers: { a: stdio } }))), []);
  assert.deepEqual(mcpNotices(await readUserMcp(put({ projects: {} }))), []);
  assert.deepEqual(mcpNotices(await readUserMcp(put(undefined))), []);
  assert.deepEqual(mcpNotices(await readUserMcp(put("{ \"mcpServers\": { secret-value"))), [{ type: "notice", kind: "mcp_degraded", reason: "not-json", count: 0 }]);
  const mixed = mcpNotices(await readUserMcp(put({ mcpServers: { ok: stdio, "bad name": stdio, "secret.value": http, ws: { type: "ws", url: "wss://example.invalid" } } })));
  assert.deepEqual(mixed, [
    { type: "notice", kind: "mcp_degraded", reason: "bad-name", count: 2 },
    { type: "notice", kind: "mcp_degraded", reason: "bad-shape", count: 1 },
  ]);
  for (const w of ["secret", "example", "bad name", '"ws"']) assert.ok(!JSON.stringify(mixed).includes(w), w);
});
