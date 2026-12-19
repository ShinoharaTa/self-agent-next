import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ackNotice } from "../../src/core/notices.ts";
import { addProject, CONTINUE_TEXT, promptHead } from "../../src/core/sessions.ts";
import { FakeRuntime, type FakeStep } from "../../src/runtime/fake.ts";
import type { Runtime } from "../../src/runtime/types.ts";
import { createFakeClock } from "../helpers/fake-clock.ts";
import { makeHarness, okTurn, turnStatus, USAGE, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

const specs = (h: Harness) => (h.runtime as FakeRuntime).specs;
const START: FakeStep = { emit: { type: "started", conversationId: "c1" } };

test("S1: セッションを作り 2 回発言すると、2 回目は 1 回目の started の会話を再開する。発言の頭は §3.3 の書式", async () => {
  h = makeHarness({ turns: [okTurn("c1", "一つ目"), okTurn("c1", "二つ目")] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "こんにちは" }, WEB);
  assert.equal(s.title, "こんにちは");
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  const t2 = h.core.send(s.id, "続き", { via: "cli" });
  await waitFor(() => turnStatus(h, t2.id) === "done");
  const [a, b] = specs(h);
  assert.equal(a!.conversationId, null);
  assert.equal(b!.conversationId, "c1");
  assert.equal(a!.cwd, h.project.path);
  // 偽の時計は 2026-12-15 07:40 UTC。時刻帯は Asia/Tokyo
  assert.equal(a!.prompt, "[2026-12-15 16:40 +09:00 出どころ=owner 入口=web]\nこんにちは");
  assert.equal(b!.prompt, "[2026-12-15 16:40 +09:00 出どころ=owner 入口=cli]\n続き");
  const lines = h.db.prepare("SELECT kind, body FROM lines WHERE session_id = ? ORDER BY seq").all(s.id).map((r) => [r.kind, JSON.parse(r.body as string).text]);
  assert.deepEqual(lines, [["user", "こんにちは"], ["assistant", "一つ目"], ["user", "続き"], ["assistant", "二つ目"]]);
});

test("発言の頭: 時刻帯の差と UTC", () => {
  const at = Date.UTC(2026, 11, 15, 7, 40);
  assert.equal(promptHead(at, "UTC", "owner", "web"), "[2026-12-15 07:40 +00:00 出どころ=owner 入口=web]");
  assert.equal(promptHead(at, "America/New_York", "retry", "cli"), "[2026-12-15 02:40 -05:00 出どころ=retry 入口=cli]");
  assert.equal(promptHead(Date.UTC(2026, 11, 15, 15, 5), "Asia/Tokyo", "owner", "web"), "[2026-12-16 00:05 +09:00 出どころ=owner 入口=web]");
});

test("S2: 一覧は display の 6 種のどれかを返し、あなたの番が先頭", async () => {
  const quotaErr: FakeStep[] = [{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }];
  const failErr: FakeStep[] = [{ emit: { type: "started", conversationId: "c2" } }, { emit: { type: "error", kind: "runtime", message: "x", raw: {} } }];
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c0" } }, { hang: true }], quotaErr, failErr, okTurn("c3")] });
  h.quota.onError = { retryDueAt: h.clock.now() + 3_600_000 };
  const p = [h.project, h.addProject("p1"), h.addProject("p2"), h.addProject("p3"), h.addProject("p4")];
  const mk = (i: number, text?: string) => h.core.createSession({ projectId: p[i]!.id, title: `s${i}`, ...(text ? { text } : {}) }, WEB);
  const running = mk(0, "a");
  await waitFor(() => turnStatus(h, running.turn!.id) === "running");
  const quota = mk(1, "b");
  await waitFor(() => turnStatus(h, quota.turn!.id) === "quota_wait");
  const failed = mk(2, "c");
  await waitFor(() => turnStatus(h, failed.turn!.id) === "failed");
  const done = mk(3, "d");
  await waitFor(() => turnStatus(h, done.turn!.id) === "done");
  const idle = mk(4);
  const queued = h.core.createSession({ projectId: p[0]!.id, title: "queued", text: "e" }, WEB);   // 同じプロジェクトで 2 つ目

  // 失敗の知らせを片付けると「失敗」、片付ける前は「あなたの番」
  assert.equal(h.core.view(failed.session.id).display, "your_turn");
  assert.equal(h.core.view(failed.session.id).detail, "failed");
  const n = h.db.prepare("SELECT id FROM notices WHERE session_id = ?").get(failed.session.id) as { id: string };
  ackNotice(h.core.ctx, n.id);

  const list = h.core.list();
  const by = Object.fromEntries(list.map((v) => [v.title, [v.display, v.detail]]));
  assert.deepEqual(by, {
    s0: ["running", "running"], s1: ["quota_wait", "retry_due_at"], s2: ["failed", "failed"],
    s3: ["your_turn", "done"], s4: ["idle", null], queued: ["running", "queued"],
  });
  assert.equal(list[0]!.title, "s3");
  const allowed = ["your_turn", "running", "quota_wait", "failed", "idle", "offline"];
  for (const v of list) assert.ok(allowed.includes(v.display));
  assert.deepEqual(h.core.list({ display: "idle" }).map((v) => v.title), ["s4"]);
  assert.deepEqual(h.core.list({ project: p[0]!.id }).map((v) => v.title).sort(), ["queued", "s0"]);
  assert.deepEqual(list.find((v) => v.title === "s3")!.caps, { perCallApproval: true, quotaResetTime: true });
  void idle; void queued;
});

test("次の発言で、前の done の知らせが片付く", async () => {
  h = makeHarness({ turns: [okTurn("c1"), [START, { hang: true }]] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  assert.equal(h.core.view(s.id).display, "your_turn");
  h.core.send(s.id, "b", WEB);
  assert.equal((h.db.prepare("SELECT handled_at FROM notices WHERE session_id = ?").get(s.id) as { handled_at: number | null }).handled_at, h.clock.now());
  assert.equal(h.core.view(s.id).display, "running");
});

test("生きたターンの在るセッションへの発言は 409、空の発言は 422", async () => {
  h = makeHarness({ turns: [[START, { hang: true }]] });
  const { session: s } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  assert.throws(() => h.core.send(s.id, "b", WEB), { status: 409, code: "turn_active" });
  assert.throws(() => h.core.send(s.id, "  ", WEB), { status: 422, code: "empty_text" });
  assert.throws(() => h.core.send("s-none", "b", WEB), { status: 404, code: "not_found" });
});

test("プロジェクトの登録: ~/.claude の下・相対パス・無い所・/・$HOME そのもの・Server の置き場の下を断る", () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  const places = { home: h.home, dataDir: join(h.tmp.dir, "data"), configDir: join(h.tmp.dir, "config") };
  const claudeDir = join(h.home, ".claude", "projects", "x");
  const dataSub = join(h.tmp.dir, "data", "x");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(dataSub, { recursive: true });
  for (const path of [claudeDir, join(h.home, ".claude"), "rel/path", join(h.tmp.dir, "nothing"), "/", h.home, dataSub]) {
    assert.throws(() => addProject(h.core.ctx, { name: "x", path }, places, WEB), { status: 422, code: "invalid_project" }, path);
  }
  // symlink と末尾の /.. は realpath で解いてから比べる
  const links = join(h.tmp.dir, "links");
  mkdirSync(links, { recursive: true });
  symlinkSync(claudeDir, join(links, "to-claude"));
  symlinkSync(h.home, join(links, "to-home"));
  symlinkSync(dataSub, join(links, "to-data"));
  for (const path of [join(links, "to-claude"), join(links, "to-home"), join(links, "to-data"), `${claudeDir}/..`, `${h.home}/.claude/projects/..`, `${join(h.tmp.dir, "data", "x")}/..`]) {
    assert.throws(() => addProject(h.core.ctx, { name: "x", path }, places, WEB), { status: 422, code: "invalid_project" }, path);
  }
  const target = join(h.tmp.dir, "work", "real");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, join(links, "to-real"));
  assert.equal(addProject(h.core.ctx, { name: "via-link", path: join(links, "to-real") }, places, WEB).path, target);
  assert.throws(() => addProject(h.core.ctx, { name: "again", path: `${target}/../real` }, places, WEB), { status: 409, code: "project_exists" });
  assert.throws(() => addProject(h.core.ctx, { name: "proj", path: join(h.tmp.dir, "work", "proj") }, places, WEB), { status: 409, code: "project_exists" });
  const ok = h.addProject("other");
  assert.equal(ok.runtime, "fake");
  assert.equal(ok.policy, "{}");
});

test("止めると終わりの競合: 止めた後に result が来ても stopped のまま（知らせ・usage を書かない）", async () => {
  const clock = createFakeClock(Date.UTC(2026, 11, 15, 7, 40));
  const fake = new FakeRuntime({ turns: [[START, { sleep: 1000 }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }]] }, clock);
  // 止める合図が届く前に子が result を出し終えた形（cancel が効かない）
  const late: Runtime = {
    id: fake.id, caps: fake.caps, probe: () => fake.probe(), fingerprint: (s) => fake.fingerprint(s),
    run: (s) => fake.run(s), answer: (t, a) => fake.answer(t, a), cancel: async () => {},
  };
  h = makeHarness({ turns: [] }, { runtime: late, clock });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => fake.specs.length === 1);
  await h.core.stopSession(s.id, WEB);
  await waitFor(() => clock.pending() === 1, "sleep");
  clock.advance(1000);
  await waitFor(() => h.scopes.stopped.length === 1, "ターンの終わり");
  assert.equal(turnStatus(h, turn!.id), "stopped");
  assert.equal((h.db.prepare("SELECT usage FROM turns WHERE id = ?").get(turn!.id) as { usage: string | null }).usage, null);
  assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM notices").get() as { n: number }).n, 0);
});

test("止めると終わりの競合: 先に done になった後の［止める］は 409 で、done のまま", async () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  await assert.rejects(h.core.stopSession(s.id, WEB), { status: 409, code: "not_active" });
  assert.equal(turnStatus(h, turn!.id), "done");
});

test("［続ける］: started の前に止まった物は、元の prompt で新しい会話になる。会話が在れば決まった文で resume", async () => {
  h = makeHarness({ turns: [[{ hang: true }], [START, { hang: true }], okTurn("c1")] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "元の頼み" }, WEB);
  await waitFor(() => specs(h).length === 1);
  await h.core.stopSession(s.id, WEB);
  const t2 = h.core.continue(s.id, WEB);
  assert.equal(t2.prompt, "元の頼み");
  await waitFor(() => turnStatus(h, t2.id) === "running" && specs(h).length === 2);
  assert.equal(specs(h)[1]!.conversationId, null);
  assert.match(specs(h)[1]!.prompt, /\n元の頼み$/);
  await waitFor(() => (h.db.prepare("SELECT conversation_id FROM sessions WHERE id = ?").get(s.id) as { conversation_id: string | null }).conversation_id === "c1");
  await h.core.stopSession(s.id, WEB);
  const t3 = h.core.continue(s.id, WEB);
  assert.equal(t3.prompt, CONTINUE_TEXT);
  await waitFor(() => turnStatus(h, t3.id) === "done");
  assert.equal(specs(h)[2]!.conversationId, "c1");
  assert.throws(() => h.core.continue(s.id, WEB), { status: 409, code: "not_resumable" });
  void turn;
});

test("セッションの作成: 無いプロジェクトは 404、text 無しならターンを作らない。監査に残る", () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  assert.throws(() => h.core.createSession({ projectId: "p-none" }, WEB), { status: 404 });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id }, WEB);
  assert.equal(turn, null);
  assert.equal(s.title, "proj");
  assert.equal(s.display, "idle");
  assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'session.create' AND target = ?").get(s.id) as { n: number }).n, 1);
});

// ---- MCP の設定の notice（#50）----

const mcpTurn = (c: string, reason?: "not-json" | "bad-name", count = 0): FakeStep[] => [
  ...(reason ? [{ emit: { type: "notice", kind: "mcp_degraded", reason, count } } as FakeStep] : []),
  ...okTurn(c),
];
const systemLines = (h: Harness, sessionId: string): string[] =>
  h.db.prepare("SELECT body FROM lines WHERE session_id = ? AND kind = 'system' ORDER BY seq").all(sessionId).map((r) => JSON.parse(r.body as string).text);
const mcpBus = (h: Harness) => h.events.filter((e) => e.type === "mcp_degraded").map((e) => (e as { reason: string }).reason);

test("MCP の notice: 行は同じ理由が続く間は最初の 1 回、理由が変わる・直ってから再発でもう 1 回。知らせは同じ理由で起動中に 1 回。別のセッションは行だけ", async () => {
  h = makeHarness({ turns: [
    mcpTurn("c1", "not-json"), mcpTurn("c1", "not-json"), mcpTurn("c1", "bad-name", 2), mcpTurn("c1"), mcpTurn("c1", "bad-name", 3),
    mcpTurn("c2", "not-json"),
  ] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "1" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  const NO_MCP = "MCP の設定を読めなかったので、MCP 無しで起こした（理由: JSON でない）";
  assert.deepEqual(systemLines(h, s.id), [NO_MCP]);
  assert.deepEqual(mcpBus(h), ["not-json"]);
  const next = async (text: string) => {
    const t = h.core.send(s.id, text, WEB);
    await waitFor(() => turnStatus(h, t.id) === "done");
  };
  await next("2");   // 同じ理由が続く → 行も知らせも出ない
  assert.deepEqual(systemLines(h, s.id), [NO_MCP]);
  await next("3");   // 理由が変わる → 行と知らせ
  assert.deepEqual(systemLines(h, s.id), [NO_MCP, "MCP の 2 個を渡さなかった（理由: 名前が決まりに合わない）"]);
  assert.deepEqual(mcpBus(h), ["not-json", "bad-name"]);
  await next("4");   // 直った → 何も出ない
  await next("5");   // 再発 → 行はもう 1 回、知らせは同じ理由なので出ない
  assert.deepEqual(systemLines(h, s.id), [NO_MCP, "MCP の 2 個を渡さなかった（理由: 名前が決まりに合わない）", "MCP の 3 個を渡さなかった（理由: 名前が決まりに合わない）"]);
  assert.deepEqual(mcpBus(h), ["not-json", "bad-name"]);
  // 別のセッション → 行は出るが、知らせは出ない
  const other = h.core.createSession({ projectId: h.addProject("p9").id, text: "x" }, WEB);
  await waitFor(() => turnStatus(h, other.turn!.id) === "done");
  assert.deepEqual(systemLines(h, other.session.id), [NO_MCP]);
  assert.deepEqual(mcpBus(h), ["not-json", "bad-name"]);
  // 行の後も返事は普通に写る
  const kinds = h.db.prepare("SELECT kind FROM lines WHERE session_id = ? ORDER BY seq").all(other.session.id).map((r) => r.kind);
  assert.deepEqual(kinds, ["user", "system", "assistant"]);
});

test("#85: オートモードの層の notice: 理由ごとに行を 1 回（数と道具の名前だけ）。MCP の知らせ（BusEvent）は出さない", async () => {
  const note = (reason: string, count: number, tools: string[] = [], other = 0) => ({ emit: { type: "notice", kind: "auto_settings", reason, count, tools, other } }) as FakeStep;
  const allow = note("permissions-allow", 3, ["Write", "mcp__x__y"], 1);
  h = makeHarness({ turns: [[allow, ...okTurn("c1")], [allow, note("auto-soft-deny", 2), note("additional-directories", 1), note("auto-environment", 4), ...okTurn("c1")]] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "1" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  const ALLOW = "許可の一覧（permissions.allow）に Bash・PowerShell 以外が 3 件在る（道具: Write・mcp__x__y・ほか 1 件）。オートモードでは分類器を飛ばしうる";
  assert.deepEqual(systemLines(h, s.id), [ALLOW]);
  const t = h.core.send(s.id, "2", WEB);
  await waitFor(() => turnStatus(h, t.id) === "done");
  assert.deepEqual(systemLines(h, s.id), [ALLOW, "オートモードの soft_deny に規則が 2 件在る（既定の規則は残した）",
    "作業フォルダの外の許し（permissions.additionalDirectories）が 1 件在る。オートモードでは、その中の操作が分類器を通らずに走りうる",
    "プロジェクト側の設定にオートモードの environment が 4 件在る（分類器の信頼先を広げうる）"]);
  assert.deepEqual(mcpBus(h), []);
});
