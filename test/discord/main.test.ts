// 口の入口（src/discord/main.ts）: 設定の読み・Server で無効なら繋がない・偽の Discord に繋いで READY・止めたら静かに終わる・
// 口を kill しても（テストの中の一時の）Server は動いている・やり直せない close で 2 で終わる。実物の Discord には繋がない。
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, loadPortSettings, startPort } from "../../src/discord/main.ts";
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

// D2a の discord_enabled が入るまでの間、一時の Server の status に discord_enabled:true を足して渡す口（テストの台だけ）
function startProxy(target: string, sock: string): Promise<Server> {
  const s = createServer((req, res) => {
    const up = request({ socketPath: target, method: req.method, path: req.url, headers: req.headers, agent: false }, (r) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => {
        let body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/api/status" && r.statusCode === 200) body = JSON.stringify({ ...JSON.parse(body), discord_enabled: true });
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
  fake.gw.heartbeatInterval = 200;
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

test("Server の status に discord_enabled が無い（D2a の前）なら、繋がずに 3 で終わる", async () => {
  const before = fake.gw.conns.length;
  const logs: string[] = [];
  const port = await startPort({ env: envFor(app.env.XDG_RUNTIME_DIR!), log: (l) => logs.push(l) });
  assert.equal(await port.done, EXIT.disabled);
  assert.equal(fake.gw.conns.length, before, "Gateway に繋がない");
  assert.ok(logs.some((l) => l.includes("無効")));
});

test("Server に繋げなければ 1 で終わる（unit が上げ直す）", async () => {
  const port = await startPort({ env: envFor(join(tmp.dir, "nowhere")), log: () => undefined });
  assert.equal(await port.done, EXIT.retry);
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
