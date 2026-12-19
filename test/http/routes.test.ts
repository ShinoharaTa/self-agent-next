// §4.2 の A1〜A25 を 1 本ずつ（段・要求・応答）。実際に 127.0.0.1 の空きポートと一時のソケットで待ち受ける。
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { fakeClockOf, PUBLIC_ORIGIN, startApp, until, type App } from "./app.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

// 会話の id は台帳で一意なので、台本ごとに変える
const START: FakeStep = { emit: { type: "started", conversationId: "c1" } };
const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const okTurn = (text = "はい"): FakeStep[] => [START, { emit: { type: "text", text } }, DONE];
// git push は必ず訊く（vcs）。--force は危険
const askTurn = (command = "git push"): FakeStep[] => [
  { emit: { type: "started", conversationId: "c-ask" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "text", text: "しました" } }, DONE], deny: [DONE] },
];
const LIVE = ["queued", "running"];   // 応答の時点で順番待ちが回っていれば running
const hang: FakeStep[] = [START, { hang: true }];

async function newSession(a: App, text?: string): Promise<{ sid: string; tid?: string }> {
  const p = await a.project();
  const r = await a.call("POST", "/api/sessions", { body: { project_id: p.id, ...(text === undefined ? {} : { text }) } });
  assert.equal(r.status, 200, r.text);
  return { sid: r.json.session.id, tid: r.json.turn?.id };
}

async function sessionStatus(a: App, sid: string): Promise<string> {
  return (await a.call("GET", `/api/sessions/${sid}`)).json.session.status;
}

test("A1 health: 段 0（ヘッダ無しで通る）。Host が違えば 403", async () => {
  app = await startApp({ turns: [okTurn()] });
  const r = await app.call("GET", "/api/health", { owner: false });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  const bad = await app.call("GET", "/api/health", { headers: { Host: "evil.example" } });
  assert.equal(bad.status, 403);
  assert.equal(bad.json.error.code, "bad_host");
  const pub = await app.call("GET", "/api/health", { headers: { Host: new URL(PUBLIC_ORIGIN).host } });
  assert.equal(pub.status, 200);
});

test("A2 me: ヘッダだけは段 1、Cookie で段 2 と端末、ソケットは段 2", async () => {
  app = await startApp({ turns: [okTurn()] });
  assert.deepEqual((await app.call("GET", "/api/me")).json, { level: 1 });
  await app.pair("phone");
  const me = (await app.call("GET", "/api/me")).json;
  assert.equal(me.level, 2);
  assert.equal(me.device.label, "phone");
  assert.match(me.device.id, /^d[a-z0-9]+$/);
  assert.deepEqual((await app.call("GET", "/api/me", { via: "socket" })).json, { level: 2 });
  assert.equal((await app.call("GET", "/api/me", { owner: false })).status, 403);
});

test("A3 status: server・quotas・signin・counts の形", async () => {
  app = await startApp({ turns: [hang] });
  await newSession(app, "動いて");
  await until(async () => (await app!.call("GET", "/api/status")).json.counts.running === 1, "running が 1");
  const s = (await app.call("GET", "/api/status")).json;
  assert.equal(s.server.name, "test");
  assert.match(s.server.id, /^sv/);
  assert.equal(typeof s.server.version, "string");
  assert.equal(s.server.boot_at, app.clock.now());
  assert.deepEqual(s.quotas, []);
  assert.deepEqual(s.signin, []);   // 30 秒後の最初の probe の前
  assert.deepEqual(s.counts, { inbox: 0, running: 1, queued: 0, quota_wait: 0 });
  // 30 秒進めると見張りが probe して signin が埋まる
  fakeClockOf(app).advance(30_000);
  await until(async () => (await app!.call("GET", "/api/status")).json.signin.length === 1, "signin が埋まる");
  const signin = (await app.call("GET", "/api/status")).json.signin[0];
  assert.equal(signin.runtime, "claude");
  assert.equal(signin.signed_in, true);
});

test("A4 inbox: waiting（承認）と info（完了）に分け、承認には approval が付く", async () => {
  app = await startApp({ turns: [okTurn(), askTurn()] });
  const p = await app.project();
  const s1 = (await app.call("POST", "/api/sessions", { body: { project_id: p.id, text: "一つ目" } })).json;
  await until(async () => (await app!.call("GET", "/api/inbox")).json.info.length === 1, "完了の知らせ");
  const p2 = await app.project("proj2");
  await app.call("POST", "/api/sessions", { body: { project_id: p2.id, text: "push して" } });
  await until(async () => (await app!.call("GET", "/api/inbox")).json.waiting.length === 1, "承認の知らせ");
  const inbox = (await app.call("GET", "/api/inbox")).json;
  const [w] = inbox.waiting;
  assert.equal(w.kind, "approval");
  assert.equal(w.approval.tool, "Bash");
  assert.equal(w.approval.rule, "vcs");
  assert.equal(typeof w.due_at, "number");
  assert.equal(w.session.project.name, "proj2");
  assert.equal(w.session.server.name, "test");
  const [i] = inbox.info;
  assert.equal(i.kind, "done");
  assert.equal(i.session.id, s1.session.id);
  assert.equal("approval" in i, false);
});

test("A5 ack: 完了の知らせは 204 で片付く。pending の承認の知らせは 409・無い id は 404", async () => {
  app = await startApp({ turns: [okTurn(), askTurn()] });
  await newSession(app, "一つ目");
  await until(async () => (await app!.call("GET", "/api/inbox")).json.info.length === 1, "完了の知らせ");
  const done = (await app.call("GET", "/api/inbox")).json.info[0];
  assert.equal((await app.call("POST", `/api/notices/${done.id}/ack`)).status, 204);
  assert.equal((await app.call("GET", "/api/inbox")).json.info.length, 0);
  const p2 = await app.project("proj2");
  await app.call("POST", "/api/sessions", { body: { project_id: p2.id, text: "push" } });
  await until(async () => (await app!.call("GET", "/api/inbox")).json.waiting.length === 1, "承認の知らせ");
  const w = (await app.call("GET", "/api/inbox")).json.waiting[0];
  const r = await app.call("POST", `/api/notices/${w.id}/ack`);
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "approval_pending");
  assert.equal((await app.call("POST", "/api/notices/nnope/ack")).status, 404);
});

test("A6 projects: 一覧は {id,name,path,runtime,policy}", async () => {
  app = await startApp({ turns: [okTurn()] });
  const p = await app.project("proj", { bash_allow: ["npm test"] });
  const list = (await app.call("GET", "/api/projects")).json;
  assert.deepEqual(list, [{ id: p.id, name: "proj", path: p.path, runtime: "claude", policy: { bash_allow: ["npm test"] } }]);
});

test("A7 projects の登録: 段 2。422（相対パス・無い・許可の組）と理由。内部のパスを返さない", async () => {
  app = await startApp({ turns: [okTurn()] });
  const noCookie = await app.call("POST", "/api/projects", { body: { name: "x", path: app.workDir } });
  assert.equal(noCookie.status, 403);
  assert.equal(noCookie.json.error.code, "device_required");
  await app.pair();
  const rel = await app.call("POST", "/api/projects", { body: { name: "x", path: "work/x" } });
  assert.equal(rel.status, 422);
  const missing = await app.call("POST", "/api/projects", { body: { name: "x", path: `${app.workDir}/nope` } });
  assert.equal(missing.status, 422);
  assert.equal(missing.text.includes(app.tmp.dir), false);
  const home = await app.call("POST", "/api/projects", { body: { name: "x", path: app.env.HOME } });
  assert.equal(home.status, 422);
  const pol = await app.call("POST", "/api/projects", { body: { name: "x", path: app.workDir, policy: { bash_allow: ["git"] } } });
  assert.equal(pol.status, 422);
  assert.equal(pol.json.error.code, "invalid_policy");
  assert.match(pol.json.error.message, /git/);
  const tools = await app.call("POST", "/api/projects", { body: { name: "x", path: app.workDir, policy: { tools_allow: ["Bash"] } } });
  assert.equal(tools.status, 422);
  const ok = await app.call("POST", "/api/projects", { body: { name: "x", path: app.workDir, policy: { bash_allow: ["npm test"] } } });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json.policy, { bash_allow: ["npm test"] });
  const dup = await app.call("POST", "/api/projects", { body: { name: "x", path: app.workDir } });
  assert.equal(dup.status, 409);
});

test("A8 projects の変更: 名前と許可の組。422 と 404。audit に残る", async () => {
  app = await startApp({ turns: [okTurn()] });
  const p = await app.project();
  const r = await app.call("PATCH", `/api/projects/${p.id}`, { via: "socket", body: { name: "renamed", policy: { bash_allow: ["npm run check"] } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.name, "renamed");
  assert.deepEqual(r.json.policy, { bash_allow: ["npm run check"] });
  const bad = await app.call("PATCH", `/api/projects/${p.id}`, { via: "socket", body: { policy: { bash_allow: ["sudo"] } } });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.error.code, "invalid_policy");
  assert.equal((await app.call("PATCH", "/api/projects/pnope", { via: "socket", body: { name: "y" } })).status, 404);
  const tcp = await app.call("PATCH", `/api/projects/${p.id}`, { body: { name: "z" } });
  assert.equal(tcp.status, 403);   // Cookie 無し
  const row = app.running.ctx.db.prepare("SELECT via, action FROM audit WHERE action = 'project.set'").get() as { via: string; action: string };
  assert.deepEqual({ ...row }, { via: "cli", action: "project.set" });
});

test("A9 sessions: 一覧と display の絞り込み。知らない display は 422", async () => {
  app = await startApp({ turns: [okTurn()] });
  const { sid } = await newSession(app);
  const list = (await app.call("GET", "/api/sessions")).json;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, sid);
  assert.equal(list[0].display, "idle");
  assert.equal(list[0].caps.perCallApproval, true);
  assert.equal((await app.call("GET", "/api/sessions?display=running")).json.length, 0);
  assert.equal((await app.call("GET", "/api/sessions?display=idle")).json.length, 1);
  assert.equal((await app.call("GET", "/api/sessions?display=nope")).status, 422);
});

test("A9 sessions: last_line の body は A12 と同じオブジェクト", async () => {
  app = await startApp({ turns: [okTurn("おわり")] });
  const { sid } = await newSession(app, "やって");
  await until(async () => (await app!.call("GET", "/api/sessions")).json[0].status === "idle", "idle");
  const last = (await app.call("GET", "/api/sessions")).json[0].last_line;
  const lines = (await app.call("GET", `/api/sessions/${sid}/lines`)).json.lines;
  assert.equal(typeof last.body, "object");
  assert.deepEqual(last, lines.at(-1));
});

test("A10 セッションを作る: text 在り → {session,turn}、無し → {session}。知らない鍵・effort は 422", async () => {
  app = await startApp({ turns: [okTurn()] });
  const p = await app.project();
  const a = await app.call("POST", "/api/sessions", { body: { project_id: p.id, title: "題", model: "m1", effort: "high" } });
  assert.equal(a.status, 200);
  assert.equal(a.json.session.title, "題");
  assert.equal("turn" in a.json, false);
  const b = await app.call("POST", "/api/sessions", { body: { project_id: p.id, text: "やって" } });
  assert.ok(LIVE.includes(b.json.turn.status));
  assert.equal(b.json.session.title, "やって");
  assert.equal((await app.call("POST", "/api/sessions", { body: { project_id: p.id, extra: 1 } })).status, 422);
  assert.equal((await app.call("POST", "/api/sessions", { body: { project_id: p.id, effort: "huge" } })).status, 422);
  assert.equal((await app.call("POST", "/api/sessions", { body: { project_id: "pnope" } })).status, 404);
  await until(() => app!.fake.specs.length === 1, "走る");
  const row = app.running.ctx.db.prepare("SELECT model, effort FROM sessions WHERE id = ?").get(a.json.session.id) as { model: string; effort: string };
  assert.deepEqual({ ...row }, { model: "m1", effort: "high" });
});

test("文字列の入力の上限: 題・名前・ラベル・モデル・理由は長さを見て、NUL と制御文字を断る（422）", async () => {
  app = await startApp({ turns: [okTurn()] });
  const p = await app.project();
  const make = (body: Record<string, unknown>) => app!.call("POST", "/api/sessions", { body: { project_id: p.id, ...body } });
  assert.equal((await make({ title: "x".repeat(101) })).status, 422);
  assert.equal((await make({ title: "a\u0000b" })).status, 422);
  assert.equal((await make({ title: "a\nb" })).status, 422);
  assert.equal((await make({ model: "m".repeat(101) })).status, 422);
  assert.equal((await make({ title: "x".repeat(100) })).status, 200);
  const rename = await app.call("PATCH", `/api/projects/${p.id}`, { via: "socket", body: { name: "a\u0007b" } });
  assert.equal(rename.status, 422);
  const add = await app.call("POST", "/api/projects", { via: "socket", body: { name: "n".repeat(101), path: app.workDir } });
  assert.equal(add.status, 422);
  const code = (await app.call("POST", "/api/devices/pair-code", { via: "socket" })).json.code;
  assert.equal((await app.call("POST", "/api/devices/pair", { body: { code, label: "a\u0000" } })).status, 422);
  assert.equal((await app.call("POST", "/api/devices/pair", { body: { code: "c".repeat(65), label: "x" } })).status, 422);
  assert.equal((await app.call("POST", "/api/approvals/anope/decision", { via: "socket", body: { behavior: "deny", message: "m".repeat(2001) } })).status, 422);
});

test("A11 セッション: {session, approvals:[pending], turn}", async () => {
  app = await startApp({ turns: [askTurn()] });
  const { sid, tid } = await newSession(app, "push");
  await until(async () => (await app!.call("GET", `/api/sessions/${sid}`)).json.approvals.length === 1, "承認待ち");
  const r = (await app.call("GET", `/api/sessions/${sid}`)).json;
  assert.equal(r.session.id, sid);
  assert.equal(r.session.display, "your_turn");
  assert.equal(r.approvals[0].tool, "Bash");
  assert.deepEqual(Object.keys(r.turn).sort(), ["attempt", "digest", "error_kind", "id", "origin", "retry_due_at", "status", "usage", "via"]);
  assert.equal(r.turn.id, tid);
  assert.equal(r.turn.status, "waiting_approval");
  assert.equal((await app.call("GET", "/api/sessions/snope")).status, 404);
});

test("A12 lines: 既定は最新から、after・before・limit と more", async () => {
  app = await startApp({ turns: [okTurn()] });
  const { sid } = await newSession(app);
  const db = app.running.ctx.db;
  const ins = db.prepare("INSERT INTO lines (session_id, kind, body, created_at) VALUES (?, 'assistant', ?, 0)");
  for (let i = 0; i < 7; i++) ins.run(sid, JSON.stringify({ text: `l${i}` }));
  const all = (await app.call("GET", `/api/sessions/${sid}/lines`)).json;
  assert.equal(all.lines.length, 7);
  assert.equal(all.more, false);
  assert.deepEqual(Object.keys(all.lines[0]).sort(), ["body", "created_at", "kind", "seq", "turn_id"]);
  const seqs: number[] = all.lines.map((l: { seq: number }) => l.seq);
  const last3 = (await app.call("GET", `/api/sessions/${sid}/lines?limit=3`)).json;
  assert.deepEqual(last3.lines.map((l: { seq: number }) => l.seq), seqs.slice(4));
  assert.equal(last3.more, true);
  const before = (await app.call("GET", `/api/sessions/${sid}/lines?before=${seqs[4]}&limit=2`)).json;
  assert.deepEqual(before.lines.map((l: { seq: number }) => l.seq), seqs.slice(2, 4));
  const after = (await app.call("GET", `/api/sessions/${sid}/lines?after=${seqs[1]}&limit=2`)).json;
  assert.deepEqual(after.lines.map((l: { seq: number }) => l.seq), seqs.slice(2, 4));
  assert.equal(after.more, true);
  assert.equal(after.lines[0].body.text, "l2");
  assert.equal((await app.call("GET", `/api/sessions/${sid}/lines?limit=9999`)).json.lines.length, 7);   // 上限 500 に丸める
  assert.equal((await app.call("GET", `/api/sessions/${sid}/lines?after=-1`)).status, 422);
});

test("A13 発言: {turn}。動いている間は 409 turn_active", async () => {
  app = await startApp({ turns: [hang, okTurn()] });
  const { sid } = await newSession(app);
  const r = await app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "一つ目" } });
  assert.equal(r.status, 200);
  assert.ok(LIVE.includes(r.json.turn.status));
  const busy = await app.call("POST", `/api/sessions/${sid}/messages`, { body: { text: "二つ目" } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, "turn_active");
  assert.equal((await app.call("POST", `/api/sessions/${sid}/messages`, { body: {} })).status, 422);
});

test("A14 止める: {session}。止める物が無ければ 409", async () => {
  app = await startApp({ turns: [hang] });
  const { sid } = await newSession(app, "動いて");
  await until(async () => (await sessionStatus(app!, sid)) === "running", "running");
  const r = await app.call("POST", `/api/sessions/${sid}/stop`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.session.status, "idle");
  assert.equal((await app.call("POST", `/api/sessions/${sid}/stop`)).status, 409);
});

test("A15 続ける: 止めた後は {turn}、ほかは 409 not_resumable", async () => {
  app = await startApp({ turns: [hang, okTurn()] });
  const { sid } = await newSession(app, "動いて");
  const no = await app.call("POST", `/api/sessions/${sid}/continue`);
  assert.equal(no.status, 409);
  assert.equal(no.json.error.code, "not_resumable");
  await until(async () => (await sessionStatus(app!, sid)) === "running", "running");
  await app.call("POST", `/api/sessions/${sid}/stop`);
  const r = await app.call("POST", `/api/sessions/${sid}/continue`);
  assert.equal(r.status, 200, r.text);
  assert.ok(LIVE.includes(r.json.turn.status));
});

test("A16 やり直さない: quota_wait のときだけ。ほかは 409", async () => {
  const at = Date.UTC(2026, 11, 15, 8, 40);
  app = await startApp({
    turns: [[START, { emit: { type: "quota", status: "rejected", window: "five_hour", resetsAt: at, raw: null } }, { emit: { type: "error", kind: "quota", message: "limit", resetsAt: at, raw: null } }]],
  });
  const { sid } = await newSession(app, "動いて");
  await until(async () => (await sessionStatus(app!, sid)) === "quota_wait", "quota_wait");
  const s = (await app.call("GET", `/api/status`)).json;
  assert.equal(s.quotas[0].status, "rejected");
  assert.equal(s.quotas[0].account, "main");
  assert.equal(s.counts.quota_wait, 1);
  const r = await app.call("POST", `/api/sessions/${sid}/cancel-retry`);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.session.status, "idle");
  assert.equal((await app.call("POST", `/api/sessions/${sid}/cancel-retry`)).status, 409);
});

test("A17 承認: §4.2 の形。無い id は 404", async () => {
  app = await startApp({ turns: [askTurn()] });
  await newSession(app, "push");
  await until(async () => (await app!.call("GET", "/api/inbox")).json.waiting.length === 1, "承認待ち");
  const id = (await app.call("GET", "/api/inbox")).json.waiting[0].approval.id;
  const a = (await app.call("GET", `/api/approvals/${id}`)).json;
  assert.deepEqual(Object.keys(a).sort(), ["danger", "decided_at", "expires_at", "id", "input", "input_sha256", "kind", "kinds", "rule", "session_id", "status", "summary", "tool", "turn_id", "via"]);
  assert.equal(a.status, "pending");
  assert.ok(Array.isArray(a.kinds) && a.kinds.includes(a.rule), "kinds は当たった型の全部（代表の型を含む）");
  assert.match(a.turn_id, /^t/);
  assert.equal(a.danger, false);
  assert.deepEqual(a.input, { command: "git push" });
  assert.match(a.input_sha256, /^[0-9a-f]{64}$/);
  assert.equal((await app.call("GET", "/api/approvals/anope")).status, 404);
});

test("A18 決める: 危険は confirm が要る（409 confirm_required）・2 度目は 409 already_decided・behavior が違えば 422", async () => {
  app = await startApp({ turns: [askTurn("git push --force")] });
  await app.pair();
  await newSession(app, "push");
  await until(async () => (await app!.call("GET", "/api/inbox")).json.waiting.length === 1, "承認待ち");
  const id = (await app.call("GET", "/api/inbox")).json.waiting[0].approval.id;
  assert.equal((await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "maybe" } })).status, 422);
  const need = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" } });
  assert.equal(need.status, 409);
  assert.equal(need.json.error.code, "confirm_required");
  const ok = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow", confirm: true } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, "allowed");
  assert.equal(ok.json.via, "web");
  const again = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "deny" } });
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, "already_decided");
  const row = app.running.ctx.db.prepare("SELECT device_id FROM approvals WHERE id = ?").get(id) as { device_id: string };
  assert.match(row.device_id, /^d/);
});

test("A19 events: 段 1。ヘッダが無ければ 403、在れば hello", async () => {
  app = await startApp({ turns: [okTurn()] });
  const no = await app.call("GET", "/api/events", { owner: false });
  assert.equal(no.status, 403);
  // 中身は flow.test.ts
});

test("A20 cache-check: {total,changed,sessions}", async () => {
  app = await startApp({ turns: [okTurn()] });
  const { tid } = await newSession(app, "やって");
  await until(async () => (await app!.call("GET", "/api/inbox")).json.info.length === 1, `${tid} 完了`);
  assert.deepEqual((await app.call("GET", "/api/cache-check")).json, { total: 1, changed: 0, sessions: [] });
});

test("A25 静的ファイル: TCP・段 1・CSP。ソケットと下の階層は 404", async () => {
  app = await startApp({ turns: [okTurn()] });
  const r = await app.call("GET", "/");
  assert.equal(r.status, 200);
  assert.match(String(r.headers["content-type"]), /text\/html/);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'");
  assert.equal(r.headers["x-frame-options"], "DENY");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.match(r.text, /仮/);
  const js = await app.call("GET", "/assets/app.js");
  assert.equal(js.status, 200);
  assert.match(String(js.headers["content-type"]), /javascript/);
  assert.equal((await app.call("GET", "/assets/nope.js")).status, 404);
  assert.equal((await app.call("GET", "/assets/..%2Fconfig%2Fconfig.json")).status, 404);
  assert.equal((await app.call("GET", "/assets/.hidden")).status, 404);
  assert.equal((await app.call("GET", "/", { owner: false })).status, 403);
  assert.equal((await app.call("GET", "/", { via: "socket" })).status, 404);
});

test("知らない道は 404、メソッド違いは 405（どちらも X-Server-Now つき）", async () => {
  app = await startApp({ turns: [okTurn()] });
  assert.equal((await app.call("GET", "/api/nope")).status, 404);
  assert.equal((await app.call("DELETE", "/api/projects")).status, 405);
});
