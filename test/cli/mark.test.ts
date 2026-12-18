// §10 の #24 の 2 つ目: SAN_TURN が在ると approve・deny・answer・project add|set・device * は終了コード 3（Server に届く前に断る）。
// ほかの命令は X-San-Turn を付けて送る（Server の側でも承認系・設定系が 403 になる）。
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { startApp, until, type App } from "../http/app.ts";
import { san } from "./cli.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const PUSH: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }], deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }] },
];

const MARKED = [
  ["approve", "a1"], ["approve", "a1", "--danger"], ["deny", "a1"], ["answer", "a1", "x"],
  ["project", "add", "p", "/tmp"], ["project", "set", "p", "--policy", "{}"],
  ["device", "pair"], ["device", "list"], ["device", "revoke", "d1"],
];

test("印が在れば（空文字でも）承認系・設定系は 3 で、Server に届かない", async () => {
  // 届けば行き先の無いソケットで 1 になるので、3 なら繋ぐ前に断っている
  for (const turn of ["t1", ""]) {
    for (const argv of MARKED) {
      for (const json of [false, true]) {
        const r = await san(null, json ? ["--json", ...argv] : argv, { env: { SAN_TURN: turn }, socketPath: "/nonexistent/san.sock" });
        assert.equal(r.code, 3, `${argv.join(" ")} (SAN_TURN=${JSON.stringify(turn)})`);
        assert.equal(r.out.length, 0);
        assert.equal(r.err.length, 1);
        if (json) assert.equal(JSON.parse(r.err[0]!).error.code, "marked_origin");
      }
    }
  }
});

test("本物の Server: 印つきの approve は届かず、承認は待ったまま。印の無い approve は通る", async () => {
  app = await startApp({ turns: [PUSH] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  assert.equal((await san(app, ["project", "add", "p", dir])).code, 0);
  assert.equal((await san(app, ["session", "new", "p", "-m", "push"])).code, 0);
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.length === 1, "承認待ち");
  const aid = (await san(app, ["--json", "inbox"])).json.waiting[0].approval.id as string;

  const r = await san(app, ["approve", aid], { extraEnv: { SAN_TURN: "t_child" } });
  assert.equal(r.code, 3);
  assert.equal((await san(app, ["--json", "inbox"])).json.waiting[0].approval.status, "pending");
  // 届いていれば gate が approval.refuse_marked を audit に残す
  const refused = app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'approval.refuse_marked'").get() as { n: number };
  assert.equal(refused.n, 0);
  // 読む命令は印が在っても通る
  assert.equal((await san(app, ["--json", "inbox"], { extraEnv: { SAN_TURN: "t_child" } })).code, 0);

  assert.equal((await san(app, ["approve", aid])).code, 0);
});

test("要求元（#50）: Server が基盤の子・確かめられないと断った 403 も終了コード 3。文で分かる", async () => {
  const o = { current: { kind: "outside" } as PeerOrigin };
  app = await startApp({ turns: [PUSH] }, { boot: { peer: async () => o.current } });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  assert.equal((await san(app, ["project", "add", "p", dir])).code, 0);
  assert.equal((await san(app, ["session", "new", "p", "-m", "push"])).code, 0);
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.length === 1, "承認待ち");
  const aid = (await san(app, ["--json", "inbox"])).json.waiting[0].approval.id as string;

  o.current = { kind: "unknown", reason: "ss が無い" };
  const r = await san(app, ["approve", aid]);
  assert.equal(r.code, 3);
  assert.match(r.err.join("\n"), /要求元を確かめられなかった/);
  const j = await san(app, ["--json", "device", "list"]);
  assert.equal(j.code, 3);
  assert.equal(JSON.parse(j.err[0]!).error.code, "origin_unknown");
  o.current = { kind: "turn", unit: "san-sv1-t1.scope" };
  const t = await san(app, ["approve", aid]);
  assert.equal(t.code, 3);
  assert.match(t.err.join("\n"), /scope の中/);
  assert.equal((await san(app, ["--json", "inbox"])).code, 0);
  o.current = { kind: "outside" };
  assert.equal((await san(app, ["approve", aid])).code, 0);
});

test("印が在れば、ほかの命令の要求に X-San-Turn が付く（無ければ付かない）", async () => {
  const dir = join(tmpdir(), `san-cli-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sock = join(dir, "api.sock");
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    const h = req.headers["x-san-turn"];
    seen.push(Array.isArray(h) ? h.join(",") : h);
    res.writeHead(200, { "Content-Type": "application/json", "X-Server-Now": "1" }).end("[]");
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    assert.equal((await san(null, ["project", "list"], { env: { SAN_TURN: "t9" }, socketPath: sock })).code, 0);
    assert.equal((await san(null, ["project", "list"], { env: { SAN_TURN: "" }, socketPath: sock })).code, 0);
    assert.equal((await san(null, ["project", "list"], { env: {}, socketPath: sock })).code, 0);
    assert.deepEqual(seen, ["t9", "", undefined]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
