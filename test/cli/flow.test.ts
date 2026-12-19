// §10 の #24 の 1 つ目: 一時のソケットに立てた Server に対して §8 の副コマンドが通り、--json の出力が JSON.parse できる（V4）。
// 1 周: プロジェクトを足す → セッションを作る → 発言 → 行を見る → 承認待ちを見る → 承認 → 終わる。質問の答え・拒否・止める・続ける・片付けるも。
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { okTurn, USAGE } from "../helpers/harness.ts";
import { startApp, until, type App } from "../http/app.ts";
import { san } from "./cli.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const PUSH: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "text", text: "push します" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  {
    waitAnswer: "r1",
    allow: [{ emit: { type: "text", text: "push しました" } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }],
    deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }],
  },
];
const QUESTION: FakeStep[] = [
  { emit: { type: "question", requestId: "q1", questions: [{ question: "どれ?", header: "選ぶ", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] } },
  { waitAnswer: "q1", allow: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }], deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }] },
];
const FORCE: FakeStep[] = [
  { emit: { type: "permission_request", requestId: "r2", tool: "Bash", input: { command: "git push --force" } } },
  { waitAnswer: "r2", allow: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }], deny: [{ emit: { type: "text", text: "やめました" } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }] },
];
const HANG: FakeStep[] = [{ hang: true }];

async function idle(a: App, sid: string): Promise<void> {
  await until(async () => (await san(a, ["--json", "session", "show", sid])).json.session.status === "idle", "idle");
}

test("1 周（人向けと --json）: 足す → 作る → 発言 → 行 → 承認待ち → 承認 → 終わる、ほかの副コマンドも通る", async () => {
  app = await startApp({ turns: [PUSH, QUESTION, FORCE, HANG, okTurn("c1", "続けました")] });
  const dir = join(app.workDir, "proj");
  mkdirSync(dir, { recursive: true });

  // プロジェクト
  let r = await san(app, ["project", "add", "proj", dir]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.match(r.text, /proj p[a-z0-9]+/);
  r = await san(app, ["project", "list", "--json"]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.map((p: { name: string }) => p.name), ["proj"]);
  r = await san(app, ["--json", "project", "set", "proj", "--policy", '{"bash_allow":["npm test"]}']);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.deepEqual(r.json.policy, { bash_allow: ["npm test"] });

  // セッションを作って発言（-m）→ 承認待ちまで
  r = await san(app, ["--json", "session", "new", "proj", "-m", "push して"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  const sid = r.json.session.id as string;
  assert.ok(r.json.turn.id);
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.length === 1, "承認待ち");

  r = await san(app, ["--json", "inbox"]);
  const notice = r.json.waiting[0];
  assert.equal(notice.kind, "approval");
  const aid = notice.approval.id as string;
  r = await san(app, ["inbox"]);
  assert.equal(r.code, 0);
  assert.ok(r.out.some((l) => l.endsWith("│ git push")), r.text);
  assert.ok(r.out.some((l) => l.includes(aid) && l.includes("vcs")), r.text);
  assert.ok(r.out.some((l) => l.includes("残り 15分")), r.text);
  assert.ok(r.out.every((l) => !l.includes("\x1b[")), "TTY でなければ色を付けない");

  r = await san(app, ["read", sid]);
  assert.deepEqual(r.out, ["> push して", "  push します"]);
  r = await san(app, ["session", "show", sid]);
  assert.ok(r.out.some((l) => l.includes(aid)), r.text);
  r = await san(app, ["--json", "session", "list"]);
  assert.equal(r.json[0].display, "your_turn");

  // 承認 → 終わる
  r = await san(app, ["approve", aid]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.ok(r.out.some((l) => l.endsWith("│ git push")), "決める前に全文");
  assert.match(r.out.at(-1)!, /^許可した a/);
  await idle(app, sid);
  r = await san(app, ["read", sid]);
  assert.deepEqual(r.out, ["> push して", "  push します", "· 許可しました", "  push しました", "返事の全文", "≡ push しました", "道具 0 回・変更 0・0 秒・全文 9 字"]);
  r = await san(app, ["session", "show", sid]);
  assert.deepEqual(r.out.slice(-3), ["  返事の全文", "  ≡ push しました", "  道具 0 回・変更 0・0 秒・全文 9 字"]);
  assert.equal((await san(app, ["--json", "session", "show", sid])).json.turn.digest.source, "full");
  r = await san(app, ["approve", aid]);
  assert.equal(r.code, 1, "2 度目は 409");
  assert.equal(r.err.length, 1);

  // 質問に答える（問いの数と違えば使い方の誤り）
  r = await san(app, ["send", sid, "訊いて"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.some((n: { kind: string }) => n.kind === "question"), "質問");
  const qid = (await san(app, ["--json", "inbox"])).json.waiting.find((n: { kind: string }) => n.kind === "question").approval.id as string;
  r = await san(app, ["answer", qid, "A", "B"]);
  assert.equal(r.code, 2);
  r = await san(app, ["--json", "answer", qid, "A"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.equal(r.json.status, "allowed");
  await idle(app, sid);
  assert.deepEqual(app.fake.specs.length, 2);

  // 危険の印: --danger が無ければ 409 confirm_required（1 行の理由）。拒否は -m の理由つき
  r = await san(app, ["send", sid, "force で"]);
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.some((n: { approval?: { danger: boolean; status: string } }) => n.approval?.danger && n.approval.status === "pending"), "危険の承認");
  const did = (await san(app, ["--json", "inbox"])).json.waiting.find((n: { approval?: { danger: boolean; status: string } }) => n.approval?.danger && n.approval.status === "pending").approval.id as string;
  r = await san(app, ["approve", did]);
  assert.equal(r.code, 1);
  assert.match(r.err.join("\n"), /--danger/);
  r = await san(app, ["deny", did, "-m", "やめて"]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.match(r.out[0]!, /^拒否した/);
  await idle(app, sid);

  // 止める → 続ける（止まっていない物は 409 で 1）
  r = await san(app, ["stop", sid]);
  assert.equal(r.code, 1, "idle は止められない");
  r = await san(app, ["send", sid, "待って"]);
  await until(async () => (await san(app!, ["--json", "session", "show", sid])).json.session.status === "running", "running");
  r = await san(app, ["--json", "stop", sid]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.equal(r.json.session.status, "idle");
  r = await san(app, ["--json", "continue", sid]);
  assert.equal(r.code, 0, r.err.join("\n"));
  assert.ok(r.json.turn.id);
  await idle(app, sid);
  r = await san(app, ["read", sid]);
  assert.deepEqual(r.out.slice(-4), ["  続けました", "返事の全文", "≡ 続けました", "道具 0 回・変更 0・0 秒・全文 5 字"]);
  r = await san(app, ["retry", "cancel", sid]);
  assert.equal(r.code, 1, "quota_wait でなければ 409");
  assert.equal(r.err.length, 1);

  // 片付ける
  r = await san(app, ["--json", "inbox"]);
  const infos = r.json.info as { id: string; kind: string }[];
  assert.ok(infos.length > 0);
  for (const n of infos) assert.equal((await san(app, ["ack", n.id])).code, 0);
  assert.equal((await san(app, ["--json", "inbox"])).json.info.length, 0);

  // 残りの副コマンド: status・cache-check・device list
  r = await san(app, ["status"]);
  assert.equal(r.code, 0);
  assert.match(r.out[0]!, /^test v/);
  r = await san(app, ["--json", "status"]);
  assert.equal(r.json.server.name, "test");
  r = await san(app, ["--json", "cache-check"]);
  assert.deepEqual(Object.keys(r.json).sort(), ["changed", "sessions", "total"]);
  r = await san(app, ["--json", "device", "list"]);
  assert.deepEqual(r.json, []);

  // 誤りの形: --json なら stderr に {error:{code,message}}、stdout は空
  r = await san(app, ["--json", "session", "show", "snope"]);
  assert.equal(r.code, 1);
  assert.equal(r.text, "");
  assert.equal(JSON.parse(r.err[0]!).error.code, "not_found");
});

test("--json の出力は全部 JSON.parse でき、人向けの行は幅 40 字ほどに収まる", async () => {
  app = await startApp({ turns: [okTurn("c1")] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  await san(app, ["project", "add", "p", dir]);
  const s = (await san(app, ["--json", "session", "new", "p", "-m", "やあ"])).json.session.id as string;
  await idle(app, s);
  const cmds = [["status"], ["inbox"], ["project", "list"], ["session", "list"], ["session", "show", s], ["read", s], ["cache-check"], ["device", "list"]];
  for (const c of cmds) {
    const j = await san(app, [...c, "--json"]);
    assert.equal(j.code, 0, `${c.join(" ")}: ${j.err.join("\n")}`);
    assert.equal(j.out.length, 1, c.join(" "));
    assert.doesNotThrow(() => JSON.parse(j.out[0]!), c.join(" "));
    const h = await san(app, c);
    // 全角は 2 桁と数える
    for (const l of h.out) assert.ok([...l].reduce((n, ch) => n + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0) <= 44, `${c.join(" ")}: ${l}`);
  }
});

test("使い方の誤りは終了コード 2（Server に繋がない）", async () => {
  const none = { socketPath: "/nonexistent/san.sock" };
  assert.equal((await san(null, [], none)).code, 2);
  assert.equal((await san(null, ["nope"], none)).code, 2);
  assert.equal((await san(null, ["send", "s1"], none)).code, 2);
  assert.equal((await san(null, ["project", "set", "p"], none)).code, 2);
  assert.equal((await san(null, ["project", "set", "p", "--policy", "{"], none)).code, 2);
  assert.equal((await san(null, ["read", "s1", "--bogus"], none)).code, 2);
  assert.equal((await san(null, ["retry", "s1"], none)).code, 2);
  const h = await san(null, ["--help"], none);
  assert.equal(h.code, 0);
  assert.match(h.text, /^使い方/);
});

test("--json のとき、使い方の誤り（2）も stderr に {error} の JSON で、stdout は空", async () => {
  const none = { socketPath: "/nonexistent/san.sock" };
  for (const argv of [["--json"], ["--json", "nope"], ["send", "s1", "--json"], ["--json", "project", "set", "p"], ["--json", "read", "s1", "--bogus"]]) {
    const r = await san(null, argv, none);
    assert.equal(r.code, 2, argv.join(" "));
    assert.equal(r.text, "");
    assert.equal(r.err.length, 1, argv.join(" "));
    assert.equal(JSON.parse(r.err[0]!).error.code, "usage", argv.join(" "));
  }
});

test("- で始まる値は --message=-x で渡せる。-m=-x は 2。使い方に書いてある", async () => {
  const none = { socketPath: "/nonexistent/san.sock" };
  assert.equal((await san(null, ["deny", "a1", "-m=-x"], none)).code, 2);
  assert.equal((await san(null, ["session", "new", "p", "-m=-x"], none)).code, 2);
  // 読めた（Server に繋ぎに行って 1）
  assert.equal((await san(null, ["deny", "a1", "--message=-x"], none)).code, 1);
  assert.equal((await san(null, ["session", "new", "p", "--message=-x"], none)).code, 1);
  // -- の後ろは値として送る
  assert.equal((await san(null, ["send", "s1", "--", "-m=-x"], none)).code, 1);
  assert.match((await san(null, ["--help"], none)).text, /--message=-x/);
});
