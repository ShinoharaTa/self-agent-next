// main.ts: 起動と終了の順（部品を包んで順番を記録する）・シグナルで 1 回だけ・終了後に何も残らない・塞がっていれば起動しない。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { parseConfig } from "../../src/config.ts";
import { clearStaleSocket } from "../../src/http/server.ts";
import { boot, LOCK_NAME, onSignals, realParts, withNodePath, type Parts } from "../../src/main.ts";
import { ClaudeRuntime } from "../../src/runtime/claude/adapter.ts";
import { FakeRuntime, type FakeStep } from "../../src/runtime/fake.ts";
import { createFakeClock } from "../helpers/fake-clock.ts";
import { FakeScopes, USAGE } from "../helpers/harness.ts";
import { makeTmpDir, type TmpDir } from "../helpers/tmp-db.ts";
import { asClaude, envFor, openSse, startApp, until, writeConfig, type App } from "./app.ts";

let app: App | undefined;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const askTurn: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }], deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }] },
];

// obj のメソッドを包み、呼ばれた時（Promise なら済んだ時も）に記録する
function spy<T extends object>(log: string[], obj: T, name: string, label: string): T {
  const rec = obj as unknown as Record<string, (...a: unknown[]) => unknown>;
  const orig = rec[name]!.bind(obj);
  rec[name] = (...a: unknown[]) => {
    log.push(label);
    const r = orig(...a);
    return r instanceof Promise ? r.then((v) => { log.push(`${label}:done`); return v; }) : r;
  };
  return obj;
}

function recording(log: string[]): Partial<Parts> {
  return {
    openDb: (p) => { log.push("db"); return spy(log, realParts.openDb(p), "close", "db.close"); },
    quota: (ctx, r) => { log.push("quota"); return realParts.quota(ctx, r); },
    gate: (o) => { log.push("gate"); const g = realParts.gate(o); spy(log, g, "sweep", "gate.sweep"); return spy(log, g, "close", "gate.close"); },
    webhook: (d) => { log.push("webhook"); const w = realParts.webhook(d); spy(log, w, "stop", "hook.stop"); return spy(log, w, "idle", "hook.idle"); },
    sessions: (d) => { log.push("sessions"); const s = realParts.sessions(d); spy(log, s, "start", "core.start"); return spy(log, s, "close", "core.close"); },
    retrier: (c, core, bus) => { log.push("retrier"); const r = realParts.retrier(c, core, bus); spy(log, r, "start", "retrier.start"); return spy(log, r, "close", "retrier.close"); },
    signin: (d) => { log.push("signin"); return spy(log, realParts.signin(d), "stop", "watch.stop"); },
    http: async (d, o) => { log.push("http"); return spy(log, await realParts.http(d, o), "close", "http.close"); },
  };
}

test("起動の順: DB → 枠 → 承認 → Webhook → core → recover → sweep → やり直し → 見張り → 待ち受け。終了はその逆の決まった順で 1 回だけ", async () => {
  // 1 回目: 承認待ちのターンを残したまま core を捨てる（前の起動の持ち主のいないターン）
  const clock = createFakeClock(Date.UTC(2026, 11, 15, 7, 40));
  const first = await startApp({ turns: [askTurn] }, { clock });
  const p = await first.project();
  const sid = (await first.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "push" } })).json.session.id as string;
  await until(async () => (await first.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "waiting_approval", "承認待ち");
  await first.running.close();

  // 2 回目: 同じ置き場で、部品を包んで起こす
  const log: string[] = [];
  const fake = new FakeRuntime({ turns: [askTurn] }, clock);
  const running = await boot({
    env: first.env, clock, port: 0,
    parts: { ...recording(log), scopes: () => new FakeScopes(), runtimes: () => { log.push("runtimes"); return [asClaude(fake)]; } },
  });
  cleanups.push(() => first.tmp.cleanup());
  assert.deepEqual(log, [
    "db", "runtimes", "quota", "gate", "webhook", "sessions", "core.start", "core.start:done", "gate.sweep",
    "retrier", "retrier.start", "signin", "http",
  ]);
  // recover は待ち受けの前に済んでいる（中断に倒れ、承認は取り消し）
  const t = running.ctx.db.prepare("SELECT status FROM turns").get() as { status: string };
  assert.equal(t.status, "interrupted");
  const a = running.ctx.db.prepare("SELECT status FROM approvals").get() as { status: string };
  assert.equal(a.status, "cancelled");

  log.length = 0;
  await Promise.all([running.close(), running.close()]);
  await running.close();
  assert.deepEqual(log, [
    "http.close", "http.close:done", "retrier.close", "gate.close", "core.close",
    "hook.stop", "hook.idle", "hook.idle:done", "watch.stop", "db.close",
  ]);
  assert.equal(running.ctx.db.isOpen, false);
});

test("起動の途中で失敗したら、作った物だけを止めて投げる", async () => {
  const tmp = makeTmpDir();
  cleanups.push(() => tmp.cleanup());
  const log: string[] = [];
  const parts = recording(log);
  await assert.rejects(boot({
    env: envFor(tmp, writeConfig(tmp)), clock: createFakeClock(0), port: 0,
    parts: { ...parts, scopes: () => new FakeScopes(), runtimes: () => [asClaude(new FakeRuntime({ turns: [] }, createFakeClock(0)))], signin: () => { throw new Error("見張りが壊れた"); } },
  }), /見張りが壊れた/);
  assert.deepEqual(log.filter((l) => /close|stop|idle/.test(l)), ["retrier.close", "gate.close", "core.close", "hook.stop", "hook.idle", "hook.idle:done", "db.close"]);
});

test("SIGTERM・SIGINT で終了が 1 回だけ走り、終わったら exit(0)", async () => {
  const proc = new EventEmitter();
  let closes = 0;
  const exits: number[] = [];
  const { promise, resolve } = Promise.withResolvers<void>();
  onSignals(async () => { closes++; }, (code) => { exits.push(code); resolve(); }, proc as unknown as NodeJS.Process);
  proc.emit("SIGTERM");
  proc.emit("SIGINT");
  proc.emit("SIGTERM");
  await promise;
  assert.equal(closes, 1);
  assert.deepEqual(exits, [0]);
});

test("終了の後に、タイマー・ソケット・ポート・SSE が残らない（本物の時計）", async () => {
  const kinds = ["Timeout", "TCPServerWrap", "PipeServerWrap", "TCPSocketWrap", "PipeWrap"];
  const count = () => process.getActiveResourcesInfo().filter((k) => kinds.includes(k)).length;
  const before = count();
  app = await startApp({ turns: [askTurn] }, { clock: "real" });
  const p = await app.project();
  await app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "push" } });
  await until(async () => (await app!.call("GET", "/api/inbox", { via: "socket" })).json.waiting.length === 1, "承認待ち（時間切れのタイマーが在る）");
  const s = await openSse(app);
  await until(() => s.frames.length >= 1, "hello");
  const { port, sock } = app;
  assert.ok(count() > before);
  await app.running.close();
  await s.ended;
  assert.equal(existsSync(sock), false);
  const refused = await new Promise<string>((resolve) => {
    const c = connect({ host: "127.0.0.1", port });
    c.once("connect", () => { c.destroy(); resolve("connected"); });
    c.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
  });
  assert.equal(refused, "ECONNREFUSED");
  await until(() => count() <= before, `資源が戻る（${process.getActiveResourcesInfo().join(",")}）`);
  app.tmp.cleanup();
  app = undefined;
});

test("ポートが塞がっていれば、台帳に触らずに起動しない", async () => {
  const blocker: Server = createServer();
  await new Promise<void>((r) => blocker.listen({ port: 0, host: "127.0.0.1" }, r));
  cleanups.push(() => new Promise<void>((r) => blocker.close(() => r())));
  const port = (blocker.address() as { port: number }).port;
  const tmp: TmpDir = makeTmpDir();
  cleanups.push(() => tmp.cleanup());
  const env = envFor(tmp, writeConfig(tmp, { port }));
  await assert.rejects(boot({ env, parts: { scopes: () => new FakeScopes() } }), /塞がっている/);
  assert.equal(existsSync(join(tmp.dir, "data", "ledger.sqlite")), false);
});

test("ソケットに別の Server が居れば起動しない（その Server の実行中のターンを倒さない）", async () => {
  app = await startApp({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { hang: true }]] });
  const p = await app.project();
  const sid = (await app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "動いて" } })).json.session.id as string;
  await until(async () => (await app!.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "running", "running");
  await assert.rejects(boot({ env: app.env, port: 0, parts: { scopes: () => new FakeScopes() } }), /別の Server/);
  assert.equal((await app.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status, "running");
});

test("子の PATH の先頭に、今の node の在るフォルダを足す（重ねない）", () => {
  assert.equal(withNodePath({ PATH: "/usr/bin:/bin" }, "/opt/node/bin/node").PATH, "/opt/node/bin:/usr/bin:/bin");
  assert.equal(withNodePath({ PATH: "/usr/bin:/opt/node/bin" }, "/opt/node/bin/node").PATH, "/opt/node/bin:/usr/bin");
  assert.equal(withNodePath({}, "/opt/node/bin/node").PATH, "/opt/node/bin");
  assert.equal(withNodePath({ PATH: "/usr/bin", HOME: "/h" }, "/n/node").HOME, "/h");
});

test("設定の claude.env_allow が ClaudeRuntime の envAllow に渡る（#38）", () => {
  const config = parseConfig({ server_name: "n", claude: { env_allow: ["MY_TOOL_HOME"] } });
  const [rt] = realParts.runtimes({ config, scopes: new FakeScopes(), env: { PATH: "/usr/bin" }, clock: createFakeClock(0) });
  assert.ok(rt instanceof ClaudeRuntime);
  assert.deepEqual(rt.envAllow, ["MY_TOOL_HOME"]);
});

test("設定の claude.permission_mode が ClaudeRuntime に渡る。既定は auto（D5b）", () => {
  for (const [claude, want] of [[{}, "auto"], [{ permission_mode: "cards" }, "cards"]] as const) {
    const config = parseConfig({ server_name: "n", claude });
    const [rt] = realParts.runtimes({ config, scopes: new FakeScopes(), env: { PATH: "/usr/bin" }, clock: createFakeClock(0) });
    assert.ok(rt instanceof ClaudeRuntime);
    assert.equal(rt.permissionMode, want);
  }
});

// 死んだ PID（子を起こして終わらせる）。socketPath を渡すと、そこに待ち受けたまま SIGKILL で死ぬ（ソケットのファイルが残る）
function deadPid(socketPath?: string): number {
  const code = socketPath
    ? `require("net").createServer().listen(${JSON.stringify(socketPath)}, () => process.kill(process.pid, "SIGKILL"))`
    : "0";
  const r = spawnSync(process.execPath, ["-e", code], { timeout: 10_000 });
  return r.pid!;
}

function lockedTmp(pid: number): { tmp: TmpDir; env: Record<string, string>; lock: string } {
  const tmp = makeTmpDir();
  cleanups.push(() => tmp.cleanup());
  const env = envFor(tmp, writeConfig(tmp));
  const lock = join(env.SAN_DATA_DIR!, LOCK_NAME);
  mkdirSync(env.SAN_DATA_DIR!, { recursive: true });
  writeFileSync(lock, String(pid));
  return { tmp, env, lock };
}

const fakeParts = (log: string[]): Partial<Parts> => ({
  ...recording(log), scopes: () => new FakeScopes(), runtimes: () => [asClaude(new FakeRuntime({ turns: [] }, createFakeClock(0)))],
});

test("データの置き場の鍵: PID が生きていれば起動を断り、台帳にも recover にも触らない", async () => {
  const { env, lock } = lockedTmp(process.pid);
  const log: string[] = [];
  await assert.rejects(boot({ env, clock: createFakeClock(0), port: 0, parts: fakeParts(log) }), /別の Server が動いている/);
  assert.deepEqual(log, []);
  assert.equal(readFileSync(lock, "utf8"), String(process.pid));   // 相手の鍵は消さない
});

test("データの置き場の鍵: 死んだ PID の鍵は取り直して起動し、終了で消す", async () => {
  const { env, lock } = lockedTmp(deadPid());
  const log: string[] = [];
  const running = await boot({ env, clock: createFakeClock(0), port: 0, parts: fakeParts(log) });
  assert.equal(readFileSync(lock, "utf8"), String(process.pid));
  await running.close();
  assert.equal(existsSync(lock), false);
});

test("起動の途中で止められたら（SIGTERM）、鍵・ソケット・台帳を放して投げる", async () => {
  const tmp = makeTmpDir();
  cleanups.push(() => tmp.cleanup());
  const env = envFor(tmp, writeConfig(tmp));
  const ac = new AbortController();
  const log: string[] = [];
  let db: { isOpen: boolean } | undefined;
  const parts = fakeParts(log);
  await assert.rejects(boot({
    env, clock: createFakeClock(0), port: 0, signal: ac.signal,
    parts: {
      ...parts,
      openDb: (p) => { const d = parts.openDb!(p); db = d; return d; },
      sessions: (d) => { const s = parts.sessions!(d); const start = s.start.bind(s); s.start = async () => { const r = await start(); ac.abort(); return r; }; return s; },
    },
  }), { name: "AbortError" });
  assert.equal(existsSync(join(env.SAN_DATA_DIR!, LOCK_NAME)), false);
  assert.equal(existsSync(join(env.XDG_RUNTIME_DIR!, "self-agent-next", "api.sock")), false);
  assert.equal(db?.isOpen, false);
  assert.equal(log.includes("http"), false);
});

test("ソケットの場所: 普通のファイルは消さずに断り、繋がらない（ECONNREFUSED）ソケットだけを消す", async () => {
  const tmp = makeTmpDir();
  cleanups.push(() => tmp.cleanup());
  const file = join(tmp.dir, "api.sock");
  writeFileSync(file, "keep");
  await assert.rejects(clearStaleSocket(file), /ソケットでない/);
  assert.equal(readFileSync(file, "utf8"), "keep");
  const stale = join(tmp.dir, "stale.sock");
  deadPid(stale);
  assert.equal(existsSync(stale), true);
  await clearStaleSocket(stale);
  assert.equal(existsSync(stale), false);
  await clearStaleSocket(join(tmp.dir, "none.sock"));   // 無ければ何もしない
});
