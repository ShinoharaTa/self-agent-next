// 1 周（セッションを作る → 発言 → SSE に行が流れる → 承認待ち → 承認 → 終わる）と、SSE の続き（Last-Event-ID）・reset・ping。
import assert from "node:assert/strict";
import { connect } from "node:net";
import { afterEach, test } from "node:test";
import { appendLine } from "../../src/core/store.ts";
import { PING_MS, REPLAY_MAX } from "../../src/http/sse.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { fakeClockOf, openSse, startApp, until, type App, type Frame, type Sse } from "./app.ts";

let app: App | undefined;
const streams: Sse[] = [];
afterEach(async () => {
  for (const s of streams.splice(0)) s.close();
  await app?.close();
  app = undefined;
});

async function sse(a: App, o: { lastEventId?: string } = {}): Promise<Sse> {
  const s = await openSse(a, o);
  streams.push(s);
  return s;
}

const of = (frames: Frame[], event: string) => frames.filter((f) => f.event === event);
const texts = (frames: Frame[]) => of(frames, "line").map((f) => f.data.body.text ?? f.data.body.name);

const SCRIPT: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "text", text: "push します" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  {
    waitAnswer: "r1",
    allow: [{ emit: { type: "text", text: "push しました" } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }],
    deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }],
  },
];

test("1 周: 作る → 発言 → SSE に行 → 承認待ち → 承認 → 終わる", async () => {
  app = await startApp({ turns: [SCRIPT] });
  await app.pair();
  const p = await app.project();
  const s = await sse(app);
  assert.equal(s.status, 200);
  await until(() => s.frames.length >= 1, "hello");
  const hello = s.frames[0]!;
  assert.equal(hello.event, "hello");
  assert.equal(hello.id, undefined);
  assert.equal(hello.data.server_id, app.running.ctx.serverId);
  assert.equal(hello.data.boot_id, app.running.bootId);
  assert.equal(hello.data.server_now, app.clock.now());
  assert.equal(hello.data.line_seq, 0);

  const created = await app.call("POST", "/api/sessions", { body: { project_id: p.id, title: "試し" } });
  const sid = created.json.session.id as string;
  const sent = await app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "push して" } });
  assert.equal(sent.status, 200);

  // 承認待ち: approval と notice が流れ、行は user → assistant
  await until(() => of(s.frames, "approval").length >= 1, "approval のイベント");
  const appr = of(s.frames, "approval")[0]!.data;
  assert.equal(appr.status, "pending");
  assert.equal(appr.rule, "vcs");
  await until(() => of(s.frames, "notice").some((f) => f.data.kind === "approval" && !f.data.handled), "notice のイベント");
  assert.deepEqual(texts(s.frames), ["push して", "push します"]);
  assert.ok(of(s.frames, "session").some((f) => f.data.id === sid && f.data.display === "your_turn" && f.data.detail === "approval"));
  // line だけに id:（= seq）
  for (const f of s.frames) assert.equal(f.id !== undefined, f.event === "line", f.event);
  assert.equal(of(s.frames, "line")[0]!.data.session_id, sid);

  const decided = await app.call("POST", `/api/approvals/${appr.id}/decision`, { body: { behavior: "allow" } });
  assert.equal(decided.status, 200, decided.text);

  await until(() => texts(s.frames).includes("push しました"), "続きの行");
  await until(() => of(s.frames, "session").some((f) => f.data.id === sid && f.data.status === "idle" && f.data.detail === "done"), "終わった");
  assert.deepEqual(texts(s.frames), ["push して", "push します", "許可しました", "push しました"]);
  assert.ok(of(s.frames, "approval").some((f) => f.data.id === appr.id && f.data.status === "allowed"));
  assert.ok(of(s.frames, "notice").some((f) => f.data.kind === "done" && !f.data.handled));
  const seqs = of(s.frames, "line").map((f) => Number(f.id));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  const turn = (await app.call("GET", `/api/sessions/${sid}`)).json.turn;
  assert.equal(turn.status, "done");
  assert.deepEqual(turn.usage, USAGE);
});

test("SSE を切って Last-Event-ID つきで繋ぎ直すと、続きの行だけが順に届き、その後も流れる", async () => {
  app = await startApp({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "text", text: "a" } }, { emit: { type: "text", text: "b" } }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }]] });
  const p = await app.project();
  const s1 = await sse(app);
  const { sid } = { sid: (await app.call("POST", "/api/sessions", { body: { project_id: p.id, text: "一" } })).json.session.id as string };
  await until(() => texts(s1.frames).length === 3, "3 行");
  const lastId = of(s1.frames, "line").at(-1)!.id!;
  s1.close();
  await until(() => app!.running.http.hub.size === 0, "切れた");
  // 切れている間に 2 行増える
  const db = app.running.ctx.db;
  const ins = db.prepare("INSERT INTO lines (session_id, kind, body, created_at) VALUES (?, 'system', ?, 0)");
  ins.run(sid, JSON.stringify({ text: "x" }));
  ins.run(sid, JSON.stringify({ text: "y" }));
  const s2 = await sse(app, { lastEventId: lastId });
  await until(() => texts(s2.frames).length === 2, "続きの 2 行");
  assert.equal(s2.frames[0]!.event, "hello");
  assert.deepEqual(texts(s2.frames), ["x", "y"]);
  assert.ok(of(s2.frames, "line").every((f) => Number(f.id) > Number(lastId)));
  // その後の行も流れ、重ならない
  const sent = await app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "二" } });
  assert.equal(sent.status, 200, sent.text);
  await until(() => texts(s2.frames).includes("b") && texts(s2.frames).length === 5, "その後の行");
  const ids = of(s2.frames, "line").map((f) => f.id);
  assert.equal(new Set(ids).size, ids.length);
  // 最新の id で繋ぎ直すと何も出し直さない
  const s3 = await sse(app, { lastEventId: ids.at(-1) });
  await until(() => s3.frames.length >= 1, "hello");
  assert.deepEqual(of(s3.frames, "line"), []);
});

test(`SSE: 続きが ${REPLAY_MAX} 行を超えると reset だけを送る`, async () => {
  app = await startApp({ turns: [[{ hang: true }]] });
  const p = await app.project();
  const sid = (await app.call("POST", "/api/sessions", { body: { project_id: p.id } })).json.session.id as string;
  const db = app.running.ctx.db;
  const ins = db.prepare("INSERT INTO lines (session_id, kind, body, created_at) VALUES (?, 'system', ?, 0)");
  ins.run(sid, JSON.stringify({ text: "base" }));
  const base = (db.prepare("SELECT MAX(seq) AS s FROM lines").get() as { s: number }).s;
  db.exec("BEGIN");
  for (let i = 0; i < REPLAY_MAX; i++) ins.run(sid, JSON.stringify({ text: `l${i}` }));
  db.exec("COMMIT");
  // ちょうど 1000 行は出し直す
  const ok = await sse(app, { lastEventId: String(base) });
  await until(() => texts(ok.frames).length === REPLAY_MAX, "1000 行");
  assert.deepEqual(of(ok.frames, "reset"), []);
  ins.run(sid, JSON.stringify({ text: "over" }));
  const over = await sse(app, { lastEventId: String(base) });
  await until(() => of(over.frames, "reset").length === 1, "reset");
  assert.deepEqual(of(over.frames, "line"), []);
  assert.deepEqual(over.frames.map((f) => f.event), ["hello", "reset"]);
});

test("SSE: 25 秒ごとに : ping。切ると hub から外れ、ping のタイマーも消える", async () => {
  app = await startApp({ turns: [[{ hang: true }]] });
  const timers = fakeClockOf(app).pending();
  const s = await sse(app);
  await until(() => s.frames.length === 1, "hello");
  assert.equal(fakeClockOf(app).pending(), timers + 1);
  fakeClockOf(app).advance(PING_MS - 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(of(s.frames, "comment"), []);
  fakeClockOf(app).advance(1);
  await until(() => of(s.frames, "comment").length === 1, "ping");
  assert.equal(of(s.frames, "comment")[0]!.comment, "ping");
  fakeClockOf(app).advance(PING_MS);
  await until(() => of(s.frames, "comment").length === 2, "2 回目の ping");
  s.close();
  await until(() => app!.running.http.hub.size === 0, "外れる");
  assert.equal(fakeClockOf(app).pending(), timers);   // ping のタイマーも消える
});

test("SSE はソケットでも繋がる（via=cli）", async () => {
  app = await startApp({ turns: [[{ hang: true }]] });
  const s = await openSse(app, { via: "socket" });
  streams.push(s);
  await until(() => s.frames.length === 1, "hello");
  assert.equal(s.frames[0]!.event, "hello");
});

test("SSE: 読まない受け手は溜まりが 2MB を超えたら切られ、ほかの受け手には流れ続ける", async () => {
  app = await startApp({ turns: [[{ hang: true }]] });
  const p = await app.project();
  const sid = (await app.call("POST", "/api/sessions", { body: { project_id: p.id } })).json.session.id as string;
  const reader = await sse(app);
  // 読まない受け手: 要求だけ送って、何も読まない
  const lazy = connect({ host: "127.0.0.1", port: app.port });
  lazy.on("error", () => {});
  lazy.pause();
  lazy.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nTailscale-User-Login: owner-login\r\n\r\n`);
  await until(() => app!.running.http.hub.size === 2, "2 本繋がる");
  const big = "x".repeat(64 * 1024);
  const N = 300;   // 約 19MB。台所のバッファを越えて溜まる
  for (let i = 0; i < N; i++) {
    appendLine(app.running.ctx, sid, null, "system", { text: `${i}:${big}` });
    if (i % 20 === 0) await new Promise((r) => setImmediate(r));
  }
  await until(() => app!.running.http.hub.size === 1, "読まない受け手が切られる", 10_000);
  await until(() => of(reader.frames, "line").length === N, "読む受け手には全部届く", 10_000);
  lazy.destroy();
});
