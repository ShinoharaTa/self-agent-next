// 口の入口（src/discord/main.ts）: 設定の読み・Server で無効なら繋がない・偽の Discord に繋いで READY・止めたら静かに終わる・
// 口を kill しても（テストの中の一時の）Server は動いている・やり直せない close で 2 で終わる。実物の Discord には繋がない。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, SERVER_RETRY_MAX_MS, apiBaseOf, gatewayUrlAllowed, loadPortSettings, startPort } from "../../src/discord/main.ts";
import { startApp, type App } from "../http/app.ts";
import { makeTmpDir, type TmpDir } from "../helpers/tmp-db.ts";
import { FakeDiscord, until } from "./fake.ts";

const MAIN = fileURLToPath(new URL("../../src/discord/main.ts", import.meta.url));
const TOKEN = "fake-bot-credential-for-tests";

let app: App;
let tmp: TmpDir;
let fake: FakeDiscord;
let proxy: Server;
let settings: string;
let proxyRun: string;   // 有効と答える Server の XDG_RUNTIME_DIR

// 一時の Server の status の discord.enabled を true にして渡す口（テストの台だけ。要求元は外のまま = 進み具合は A27 で断られて出ない）
function startProxy(target: string, sock: string): Promise<Server> {
  const s = createServer((req, res) => {
    const up = request({ socketPath: target, method: req.method, path: req.url, headers: req.headers, agent: false }, (r) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => {
        let body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/api/status" && r.statusCode === 200) {
          const j = JSON.parse(body);
          body = JSON.stringify({ ...j, discord: { ...j.discord, enabled: true } });
        }
        const headers = { ...r.headers };
        delete headers["content-length"];
        res.writeHead(r.statusCode ?? 502, headers);
        res.end(body);
      });
    });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  return new Promise((resolve) => s.listen(sock, () => resolve(s)));
}

before(async () => {
  app = await startApp({ turns: [[]] }, { clock: "real" });
  tmp = makeTmpDir();
  fake = await FakeDiscord.start();
  fake.gw.heartbeatInterval = 1000;   // 口の下限（1 秒）以上
  settings = join(tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  proxyRun = join(tmp.dir, "run");
  mkdirSync(join(proxyRun, "self-agent-next"), { recursive: true, mode: 0o700 });
  proxy = await startProxy(app.sock, join(proxyRun, "self-agent-next", "api.sock"));
});

after(async () => {
  await new Promise<void>((r) => proxy.close(() => r()));
  await fake.close();
  await app.close();
  tmp.cleanup();
});

function envFor(runDir: string): Record<string, string> {
  return { ...app.env, XDG_RUNTIME_DIR: runDir, SAN_DISCORD_CONFIG: settings, SAN_DISCORD_API: fake.apiBase };
}

type Child = { proc: ChildProcess; lines: string[]; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> };

function spawnPort(env: Record<string, string>): Child {
  const proc = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "pipe", "pipe"] });
  const lines: string[] = [];
  for (const s of [proc.stdout!, proc.stderr!]) {
    s.setEncoding("utf8");
    s.on("data", (c: string) => lines.push(...c.split("\n").filter((l) => l !== "")));
  }
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
  return { proc, lines, exit };
}

async function health(): Promise<number> {
  return (await app.call("GET", "/api/health", { via: "socket" })).status;
}

test("口の設定: 0600 でなければ・知らない鍵・空のトークンは断り、値を出さない", () => {
  const p = join(tmp.dir, "bad.json");
  writeFileSync(p, JSON.stringify({ token: TOKEN }));
  chmodSync(p, 0o644);
  assert.throws(() => loadPortSettings(p), /chmod 600/);
  chmodSync(p, 0o600);
  assert.deepEqual(loadPortSettings(p), { token: TOKEN });
  writeFileSync(p, JSON.stringify({ token: TOKEN, owner_user_id: "1" }));
  assert.throws(() => loadPortSettings(p), (e: Error) => /owner_user_id/.test(e.message) && !e.message.includes(TOKEN));
  writeFileSync(p, JSON.stringify({ token: " " }));
  assert.throws(() => loadPortSettings(p), /token/);
  assert.throws(() => loadPortSettings(join(tmp.dir, "none.json")), /ファイルが無い/);
});

test("Server の status の discord.enabled が true でなければ、繋がずに 3 で終わる", async () => {
  const before = fake.gw.conns.length;
  const logs: string[] = [];
  const port = await startPort({ env: envFor(app.env.XDG_RUNTIME_DIR!), log: (l) => logs.push(l) });
  assert.equal(await port.done, EXIT.disabled);
  assert.equal(fake.gw.conns.length, before, "Gateway に繋がない");
  assert.ok(logs.some((l) => l.includes("無効")));
});

test("Server が落ちていれば、終わらずに待って訊き直し、戻れば続ける（待ちのログは最初の 1 行だけ）", async () => {
  assert.equal(SERVER_RETRY_MAX_MS, 60_000);
  const run = join(tmp.dir, "late");
  mkdirSync(join(run, "self-agent-next"), { recursive: true, mode: 0o700 });
  const logs: string[] = [];
  const n = fake.gw.conns.length;
  const starting = startPort({ env: envFor(run), log: (l) => logs.push(l), serverRetryBaseMs: 20, serverRetryMaxMs: 80 });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(logs.filter((l) => l.includes("待って訊き直す")).length, 1, logs.join("\n"));
  const late = await startProxy(app.sock, join(run, "self-agent-next", "api.sock"));
  try {
    const port = await starting;
    await fake.gw.conn(n);
    await until(() => logs.some((l) => l.includes("READY")), "READY");
    assert.ok(logs.some((l) => l.includes("続ける")));
    port.stop();
    assert.equal(await port.done, EXIT.stopped);
  } finally {
    await new Promise<void>((r) => late.close(() => r()));
  }
});

test("Server を待っている間に止められたら 0 で終わる", async () => {
  const ac = new AbortController();
  const starting = startPort({ env: envFor(join(tmp.dir, "nowhere")), log: () => undefined, serverRetryBaseMs: 20, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  assert.equal(await (await starting).done, EXIT.stopped);
});

test("API の行き先: 既定以外は 127.0.0.1・localhost の http だけ。ほかは 2 で終わる", async () => {
  assert.deepEqual(apiBaseOf({}), { base: "https://discord.com/api/v10", local: false });
  assert.equal(apiBaseOf({ SAN_DISCORD_API: "http://localhost:9/api/v10" }).local, true);
  for (const bad of ["https://example.com/api", "http://10.0.0.1:1/api", "ftp://127.0.0.1/", "nonsense"]) {
    assert.throws(() => apiBaseOf({ SAN_DISCORD_API: bad }), /SAN_DISCORD_API/, bad);
  }
  const logs: string[] = [];
  const port = await startPort({ env: { ...envFor(proxyRun), SAN_DISCORD_API: "https://example.com/api/v10" }, log: (l) => logs.push(l) });
  assert.equal(await port.done, EXIT.fatal);
});

test("Gateway の行き先: 既定は wss:// の discord.gg とその下位だけ、差し替えは ws://127.0.0.1 だけ", () => {
  assert.ok(gatewayUrlAllowed("wss://gateway.discord.gg", false));
  assert.ok(gatewayUrlAllowed("wss://gateway-us-east1-b.discord.gg", false));
  assert.ok(gatewayUrlAllowed("wss://discord.gg", false));
  for (const bad of ["ws://gateway.discord.gg", "wss://discord.gg.example.com", "wss://evildiscord.gg", "wss://127.0.0.1", "nonsense"]) {
    assert.equal(gatewayUrlAllowed(bad, false), false, bad);
  }
  assert.ok(gatewayUrlAllowed("ws://127.0.0.1:1234/gateway", true));
  for (const bad of ["wss://gateway.discord.gg", "ws://localhost:1/", "ws://10.0.0.1/"]) assert.equal(gatewayUrlAllowed(bad, true), false, bad);
});

test("偽の Discord に繋いで READY。SIGTERM で 1000 で閉じて 0 で終わる", async () => {
  const n = fake.gw.conns.length;
  const c = spawnPort(envFor(proxyRun));
  await until(() => c.lines.some((l) => l.includes("READY")), "READY のログ", 15_000);
  const conn = await fake.gw.conn(n);
  assert.equal(conn.received.find((p) => p.op === 2)?.d.token, TOKEN);
  c.proc.kill("SIGTERM");
  assert.deepEqual(await c.exit, { code: EXIT.stopped, signal: null });
  await until(() => conn.clientCloseCode !== null, "close");
  assert.equal(conn.clientCloseCode, 1000);
  assert.ok(c.lines.every((l) => !l.includes(TOKEN)), "ログにトークンが無い");
});

test("口を kill しても Server は動いている", async () => {
  const n = fake.gw.conns.length;
  const c = spawnPort(envFor(proxyRun));
  await until(() => c.lines.some((l) => l.includes("READY")), "READY のログ", 15_000);
  await fake.gw.conn(n);
  c.proc.kill("SIGKILL");
  assert.equal((await c.exit).signal, "SIGKILL");
  assert.equal(await health(), 200);
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).status, 200);
});

test("やり直せない close（4004）なら 2 で終わり（unit は上げ直さない）、トークンを出さない", async () => {
  const n = fake.gw.conns.length;
  const c = spawnPort(envFor(proxyRun));
  await until(() => c.lines.some((l) => l.includes("READY")), "READY のログ", 15_000);
  (await fake.gw.conn(n)).close(4004, "Authentication failed.");
  assert.deepEqual(await c.exit, { code: EXIT.fatal, signal: null });
  assert.ok(c.lines.some((l) => l.includes("4004")));
  assert.ok(c.lines.every((l) => !l.includes(TOKEN)));
  assert.equal(await health(), 200);
});
