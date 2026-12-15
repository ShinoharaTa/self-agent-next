// §10 の #24 の 3 つ目: Server が居ないときは終了コード 1 と 1 行の理由。
// read --follow は SSE で続きの行を出し、切れたら続きから繋ぎ直す。SIGINT（signal）で静かに終わる。
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { run } from "../../src/cli/san.ts";
import { boot, type Running } from "../../src/main.ts";
import { FakeRuntime } from "../../src/runtime/fake.ts";
import { FakeScopes, okTurn } from "../helpers/harness.ts";
import { asClaude, startApp, until, type App } from "../http/app.ts";
import { san } from "./cli.ts";

let app: App | undefined;
let second: Running | undefined;
afterEach(async () => {
  await second?.close();
  second = undefined;
  await app?.close();
  app = undefined;
});

test("Server が居ない・ソケットが無い・ソケットでない物が在る: 終了コード 1 と 1 行の理由", async () => {
  app = await startApp({ turns: [okTurn("c1")] });
  assert.equal((await san(app, ["status"])).code, 0);
  const env = app.env;
  const sock = app.sock;
  await app.running.close();

  for (const argv of [["status"], ["inbox"], ["session", "list"], ["read", "s1"], ["read", "s1", "--follow"], ["send", "s1", "x"]]) {
    const r = await san(null, argv, { env });
    assert.equal(r.code, 1, argv.join(" "));
    assert.equal(r.out.length, 0);
    assert.deepEqual(r.err, ["san: Server に繋げない（動いていないか、ソケットが無い）"], argv.join(" "));
  }
  const j = await san(null, ["--json", "status"], { env });
  assert.equal(j.code, 1);
  assert.equal(JSON.parse(j.err[0]!).error.code, "unreachable");

  // ソケットの場所に普通のファイル
  writeFileSync(sock, "");
  const f = await san(null, ["status"], { env });
  assert.equal(f.code, 1);
  assert.equal(f.err.length, 1);

  // XDG_RUNTIME_DIR が無い（ソケットの置き場が決まらない）
  const { XDG_RUNTIME_DIR: _, ...noRun } = env;
  const n = await san(null, ["status"], { env: noRun });
  assert.equal(n.code, 1);
  assert.equal(n.err.length, 1);
});

test("read --follow: 続きの行を出し、Server が上がり直したら続きから繋ぎ直す。signal で静かに 0", async () => {
  app = await startApp({ turns: [okTurn("c1", "一つ目"), okTurn("c1", "二つ目")] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  await san(app, ["project", "add", "p", dir]);
  const sid = (await san(app, ["--json", "session", "new", "p", "-m", "1"])).json.session.id as string;
  const idle = async () => until(async () => (await san(app!, ["--json", "session", "show", sid])).json.session.status === "idle", "idle");
  await idle();

  const out: string[] = [];
  const err: string[] = [];
  const ac = new AbortController();
  const following = run(["read", sid, "--follow"], { env: app.env, signal: ac.signal, retryMs: 300, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
  await until(() => out.includes("  一つ目"), "最初の行");
  // SSE が繋がるのを待ってから発言（hello を受ける前の行も出し直しで届くが、ここでは流れで受ける）
  await until(() => app!.running.http.hub.size === 1, "SSE");
  await san(app, ["send", sid, "2"]);
  await until(() => out.includes("  二つ目"), "SSE の続きの行");

  // Server を止め、同じ置き場で上げ直す。繋ぎ直す前に行を足す（Last-Event-ID の続きで届く）
  await app.running.close();
  await until(() => err.includes("切れた。繋ぎ直す…"), "切れた知らせ");
  const fake = new FakeRuntime({ turns: [okTurn("c1", "三つ目")] }, app.clock);
  second = await boot({ env: app.env, clock: app.clock, port: 0, webDir: join(app.tmp.dir, "web"), parts: { scopes: () => new FakeScopes(), runtimes: () => [asClaude(fake)] } });
  const sent = await san(null, ["send", sid, "3"], { env: app.env });
  assert.equal(sent.code, 0, sent.err.join("\n"));
  await until(() => out.includes("  三つ目"), "繋ぎ直した後の行", 10_000);
  assert.deepEqual(out, ["> 1", "  一つ目", "> 2", "  二つ目", "> 3", "  三つ目"]);
  assert.ok(err.includes("繋ぎ直した"));

  ac.abort();
  assert.equal(await following, 0);
  assert.deepEqual(err, ["切れた。繋ぎ直す…", "繋ぎ直した"]);
  await until(() => second!.http.hub.size === 0, "SSE を閉じた");
});

test("read --follow の --json は 1 行ごとに 1 つの JSON", async () => {
  app = await startApp({ turns: [okTurn("c1", "はい")] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  await san(app, ["project", "add", "p", dir]);
  const sid = (await san(app, ["--json", "session", "new", "p", "-m", "やあ"])).json.session.id as string;
  const out: string[] = [];
  const ac = new AbortController();
  const following = run(["--json", "read", sid, "--follow"], { env: app.env, signal: ac.signal, retryMs: 50, io: { out: (s) => out.push(s), err: () => {} } });
  await until(() => out.length >= 2, "2 行");
  ac.abort();
  assert.equal(await following, 0);
  const lines = out.map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.kind, l.body.text]), [["user", "やあ"], ["assistant", "はい"]]);
  assert.ok(lines.every((l) => typeof l.seq === "number"));
});

test("通常の要求は時間切れで 1、1 回目の SIGINT（signal）で 130 に止まる。read --follow は 5 回繋ぎ直して戻らなければ 1", async () => {
  const dir = join(tmpdir(), `san-cli-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sock = join(dir, "api.sock");
  const server = createServer(() => { /* 答えない */ });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const slow = await san(null, ["status"], { socketPath: sock, timeoutMs: 200 });
    assert.equal(slow.code, 1);
    assert.deepEqual(slow.err, ["san: Server が 0 秒答えない"]);

    const ac = new AbortController();
    const started = Date.now();
    const pending = san(null, ["inbox"], { socketPath: sock, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const r = await pending;
    assert.equal(r.code, 130);
    assert.deepEqual([r.out, r.err], [[], []]);
    assert.ok(Date.now() - started < 5000);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }

  app = await startApp({ turns: [okTurn("c1")] });
  const pdir = join(app.workDir, "p");
  mkdirSync(pdir, { recursive: true });
  await san(app, ["project", "add", "p", pdir]);
  const sid = (await san(app, ["--json", "session", "new", "p", "-m", "やあ"])).json.session.id as string;
  const err: string[] = [];
  const following = run(["read", sid, "--follow"], { env: app.env, retryMs: 10, io: { out() {}, err: (s) => err.push(s) } });
  await until(() => app!.running.http.hub.size === 1, "SSE");
  await app.running.close();
  const started = Date.now();
  assert.equal(await following, 1);
  assert.deepEqual(err, ["切れた。繋ぎ直す…", "san: Server に繋げない（5 回繋ぎ直した）"]);
  assert.ok(Date.now() - started >= 10 + 20 + 40 + 80 + 160, "間を倍ずつ広げる");
});
