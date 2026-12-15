// §2 の移りの表の各行に 1 つ以上（interrupted は recover.test.ts）。
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { RETRY_TEXT } from "../../src/core/sessions.ts";
import type { FakeRuntime, FakeStep } from "../../src/runtime/fake.ts";
import { makeHarness, okTurn, turnStatus, USAGE, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

const START: FakeStep = { emit: { type: "started", conversationId: "c1" } };
const ASK: FakeStep = { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } };

function session(h: Harness, text?: string) {
  return h.core.createSession({ projectId: h.project.id, ...(text === undefined ? {} : { text }) }, WEB);
}
function sessionStatus(h: Harness, id: string): string {
  return (h.db.prepare("SELECT status FROM sessions WHERE id = ?").get(id) as { status: string }).status;
}
function approvals(h: Harness, turnId: string): { id: string; status: string; via: string | null }[] {
  return h.db.prepare("SELECT id, status, via FROM approvals WHERE turn_id = ? ORDER BY rowid").all(turnId) as never;
}
function notices(h: Harness, sessionId: string): { kind: string; handled_at: number | null }[] {
  return h.db.prepare("SELECT kind, handled_at FROM notices WHERE session_id = ? ORDER BY rowid").all(sessionId).map((r) => ({ ...r })) as never;
}
const specs = (h: Harness) => (h.runtime as FakeRuntime).specs;

test("（無し）→ queued: 発言でターンが出来、生きたターンが在れば 409", () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  h.quota.blocked = h.clock.now() + 60_000;   // 始めさせない
  const { session: s, turn } = session(h, "やって");
  assert.equal(turn!.status, "queued");
  assert.equal(sessionStatus(h, s.id), "queued");
  const line = h.db.prepare("SELECT kind, body FROM lines WHERE turn_id = ?").get(turn!.id) as { kind: string; body: string };
  assert.deepEqual([line.kind, JSON.parse(line.body)], ["user", { text: "やって" }]);
  assert.throws(() => h.core.send(s.id, "もう一つ", WEB), { status: 409, code: "turn_active" });
});

test("queued → running: 塞がりが解けると古い順に始まり、owner_boot・unit・prompt_hash を書く", async () => {
  h = makeHarness({ turns: [[START, { hang: true }]], fingerprint: "fp1" });
  h.quota.blocked = h.clock.now() + 60_000;
  const { session: s, turn } = session(h, "やって");
  h.clock.advance(59_999);
  assert.equal(turnStatus(h, turn!.id), "queued");
  h.quota.blocked = null;
  h.clock.advance(1);
  assert.equal(turnStatus(h, turn!.id), "running");
  const t = h.db.prepare("SELECT owner_boot, unit, started_at FROM turns WHERE id = ?").get(turn!.id) as Record<string, unknown>;
  assert.equal(t.owner_boot, h.bootId);
  assert.equal(t.unit, `san-${h.serverId}-${turn!.id}.scope`);
  assert.equal(t.started_at, h.clock.now());
  assert.equal((h.db.prepare("SELECT prompt_hash FROM sessions WHERE id = ?").get(s.id) as { prompt_hash: string }).prompt_hash, "fp1");
  await waitFor(() => specs(h).length === 1, "run");
  assert.equal(specs(h)[0]!.unit, t.unit);
  assert.deepEqual(specs(h)[0]!.env, { SAN_TURN: turn!.id });
});

test("running → waiting_approval: Gate.ask が pending を返す", async () => {
  h = makeHarness({ turns: [[START, ASK, { hang: true }]] });
  h.gate.mode = "pending";
  const { session: s, turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  assert.equal(sessionStatus(h, s.id), "waiting_approval");
  assert.equal(h.gate.asks[0]!.kind, "permission");
  assert.equal(h.gate.asks[0]!.cwd, h.project.path);
  assert.equal(approvals(h, turn!.id)[0]!.status, "pending");
});

test("waiting_approval → running: 待っている答えが 0 になると戻り、許可の枝へ進む", async () => {
  h = makeHarness({ turns: [[START, ASK, { waitAnswer: "r1", allow: [{ emit: { type: "text", text: "通した" } }, { hang: true }], deny: [] }]] });
  h.gate.mode = "pending";
  const { turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  assert.equal(h.gate.decide(approvals(h, turn!.id)[0]!.id, "allow"), true);
  await waitFor(() => turnStatus(h, turn!.id) === "running");
  await waitFor(() => h.db.prepare("SELECT 1 FROM lines WHERE turn_id = ? AND kind = 'assistant'").get(turn!.id) !== undefined, "許可の枝");
  assert.equal(h.gate.decide(approvals(h, turn!.id)[0]!.id, "deny"), false);   // 2 度目は負け
});

test("waiting_approval → running: 拒否でもターンは続く", async () => {
  h = makeHarness({ turns: [[START, ASK, { waitAnswer: "r1", allow: [], deny: [{ emit: { type: "text", text: "断られた" } }] }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }]] });
  h.gate.mode = "pending";
  const { turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  h.gate.decide(approvals(h, turn!.id)[0]!.id, "deny");
  await waitFor(() => turnStatus(h, turn!.id) === "done");
});

test("→ done: usage を残し、notices に done、セッションは idle", async () => {
  h = makeHarness({ turns: [okTurn("c1", "終わりました")] });
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  const t = h.db.prepare("SELECT usage, ended_at FROM turns WHERE id = ?").get(turn!.id) as { usage: string; ended_at: number };
  assert.deepEqual(JSON.parse(t.usage), USAGE);
  assert.equal(t.ended_at, h.clock.now());
  assert.equal(sessionStatus(h, s.id), "idle");
  assert.deepEqual(notices(h, s.id), [{ kind: "done", handled_at: null }]);
  assert.ok(h.events.some((e) => e.type === "turn.ended" && e.turnId === turn!.id && e.status === "done"));
  await waitFor(() => h.scopes.stopped.includes(`san-${h.serverId}-${turn!.id}.scope`), "scope の停止");
});

test("→ quota_wait: onQuotaError が retryDueAt を返すと待ち、知らせは作らない", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "quota", status: "rejected", window: "five_hour", resetsAt: 1, raw: {} } }, { emit: { type: "error", kind: "quota", message: "limit", resetsAt: 1, raw: {} } }]] });
  const due = h.clock.now() + 3_600_000;
  h.quota.onError = { retryDueAt: due };
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "quota_wait");
  assert.equal((h.db.prepare("SELECT retry_due_at FROM turns WHERE id = ?").get(turn!.id) as { retry_due_at: number }).retry_due_at, due);
  assert.equal(h.quota.seenEvents.length, 1);
  assert.deepEqual(notices(h, s.id), []);
  assert.equal(h.core.view(s.id).display, "quota_wait");
  assert.equal(h.core.view(s.id).retry_due_at, due);
});

test("→ failed: error で error_kind・error_raw を残し、notices に failed", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "runtime", message: "error_during_execution", raw: { subtype: "error_during_execution" } } }]] });
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  const t = h.db.prepare("SELECT error_kind, error_raw FROM turns WHERE id = ?").get(turn!.id) as { error_kind: string; error_raw: string };
  assert.equal(t.error_kind, "runtime");
  assert.deepEqual(JSON.parse(t.error_raw), { subtype: "error_during_execution" });
  assert.deepEqual(notices(h, s.id).map((n) => n.kind), ["failed"]);
  assert.equal(sessionStatus(h, s.id), "failed");
});

test("→ failed: 枠の error でも onQuotaError が fail なら失敗", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }]] });
  const { turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  assert.equal((h.db.prepare("SELECT error_kind FROM turns WHERE id = ?").get(turn!.id) as { error_kind: string }).error_kind, "quota");
});

test("→ failed: 反復が投げる・終わりの Event 無しで終わると crashed", async () => {
  h = makeHarness({ turns: [[START, { throw: "child exited" }], [START]] });
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  const t2 = h.core.continue(s.id, WEB);
  await waitFor(() => turnStatus(h, t2.id) === "failed");
  for (const id of [turn!.id, t2.id]) {
    assert.equal((h.db.prepare("SELECT error_kind FROM turns WHERE id = ?").get(id) as { error_kind: string }).error_kind, "crashed");
  }
});

test("waiting_approval の間に反復が投げると failed で、pending の承認は cancelled", async () => {
  h = makeHarness({ turns: [[START, ASK, { throw: "child exited" }]] });
  h.gate.mode = "pending";
  const { turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  assert.deepEqual(approvals(h, turn!.id).map((a) => [a.status, a.via]), [["cancelled", "system"]]);
  assert.deepEqual(h.gate.ended, [turn!.id]);
});

test("waiting_approval の間に result が来ると done で、pending の承認は cancelled", async () => {
  h = makeHarness({ turns: [[START, ASK, { emit: { type: "result", conversationId: "c1", usage: USAGE } }]] });
  h.gate.mode = "pending";
  const { turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  assert.deepEqual(approvals(h, turn!.id).map((a) => a.status), ["cancelled"]);
});

test("queued → stopped: 動いていないので基盤は止めない", async () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  h.quota.blocked = h.clock.now() + 60_000;
  const { session: s, turn } = session(h, "やって");
  await h.core.stopSession(s.id, WEB);
  assert.equal(turnStatus(h, turn!.id), "stopped");
  assert.equal(sessionStatus(h, s.id), "idle");
  assert.equal(specs(h).length, 0);
});

test("running → stopped: cancel して error(kind=stopped) は失敗にせず、知らせも作らない", async () => {
  h = makeHarness({ turns: [[START, { hang: true }]] });
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => specs(h).length === 1);
  await h.core.stopSession(s.id, WEB);
  assert.equal(turnStatus(h, turn!.id), "stopped");
  await waitFor(() => h.scopes.stopped.length === 1, "scope の停止");
  assert.equal(turnStatus(h, turn!.id), "stopped");
  assert.deepEqual(notices(h, s.id), []);
  assert.equal(h.core.view(s.id).display, "idle");
  assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'turn.stop' AND target = ?").get(turn!.id) as { n: number }).n, 1);
});

test("waiting_approval → stopped: pending の承認は cancelled", async () => {
  h = makeHarness({ turns: [[START, ASK, { waitAnswer: "r1", allow: [], deny: [] }]] });
  h.gate.mode = "pending";
  const { session: s, turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  await h.core.stopSession(s.id, WEB);
  assert.equal(turnStatus(h, turn!.id), "stopped");
  assert.deepEqual(approvals(h, turn!.id).map((a) => a.status), ["cancelled"]);
});

test("Ctx の共有: 別の所（Gate）が core のトランザクションの中で emit した物は、確定の後に流れる", async () => {
  h = makeHarness({ turns: [[START, ASK, { waitAnswer: "r1", allow: [], deny: [] }]] });
  h.gate.mode = "pending";
  const { session: s, turn } = session(h, "push して");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  const id = approvals(h, turn!.id)[0]!.id;
  await h.core.stopSession(s.id, WEB);
  const i = h.events.findIndex((e) => e.type === "approval" && e.approvalId === id);
  assert.ok(i >= 0, "approval が流れた");
  assert.deepEqual(h.inTx, [], "トランザクションの中では流れない");
});

test("質問の答えは「答えました」の行（許可・拒否と分ける）", async () => {
  const q: FakeStep = { emit: { type: "question", requestId: "q1", questions: [{ question: "どれ?", header: "選ぶ", multiSelect: false, options: [{ label: "A", description: "a" }] }] } };
  h = makeHarness({ turns: [[START, q, { waitAnswer: "q1", allow: [{ hang: true }], deny: [] }]] });
  h.gate.mode = "pending";
  const { turn } = session(h, "選んで");
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  assert.deepEqual([h.gate.asks[0]!.kind, h.gate.asks[0]!.tool], ["question", "AskUserQuestion"]);
  h.gate.decide(approvals(h, turn!.id)[0]!.id, "allow");
  await waitFor(() => turnStatus(h, turn!.id) === "running");
  const sys = h.db.prepare("SELECT body FROM lines WHERE turn_id = ? AND kind = 'system'").all(turn!.id).map((r) => JSON.parse(r.body as string).text);
  assert.deepEqual(sys, ["答えました"]);
});

test("quota_wait → stopped: ［止める］", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }]] });
  h.quota.onError = { retryDueAt: h.clock.now() + 3_600_000 };
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "quota_wait");
  await h.core.stopSession(s.id, WEB);
  assert.equal(turnStatus(h, turn!.id), "stopped");
});

test("quota_wait → retried: やり直しで同じ会話を origin=retry・attempt+1 で resume する", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }], okTurn("c1")] });
  h.quota.onError = { retryDueAt: h.clock.now() + 3_600_000 };
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "quota_wait");
  h.core.retry(turn!.id);
  assert.equal(turnStatus(h, turn!.id), "retried");
  const next = h.db.prepare("SELECT * FROM turns WHERE retry_of = ?").get(turn!.id) as { id: string; origin: string; attempt: number; prompt: string };
  assert.deepEqual([next.origin, next.attempt, next.prompt], ["retry", 1, RETRY_TEXT]);
  await waitFor(() => turnStatus(h, next.id) === "done");
  assert.equal(specs(h)[1]!.conversationId, "c1");
  assert.match(specs(h)[1]!.prompt, /出どころ=retry 入口=web\]\n利用枠が解けました/);
  assert.ok(h.events.some((e) => e.type === "turn.ended" && e.turnId === turn!.id && e.status === "retried"));
  h.core.retry(turn!.id);   // 2 度目は何もしない
  assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_id = ?").get(s.id) as { n: number }).n, 2);
});

test("quota_wait → stopped: ［やり直さない］と、待ちの間の発言（その発言が新しいターン）", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }], [START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }], okTurn("c1")] });
  h.quota.onError = { retryDueAt: h.clock.now() + 3_600_000 };
  const { session: s, turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "quota_wait");
  h.core.cancelRetry(s.id, WEB);
  assert.equal(turnStatus(h, turn!.id), "stopped");
  assert.throws(() => h.core.cancelRetry(s.id, WEB), { status: 409, code: "not_quota_wait" });

  const t2 = h.core.send(s.id, "もう一度", WEB);
  await waitFor(() => turnStatus(h, t2.id) === "quota_wait");
  const t3 = h.core.send(s.id, "待たずに", WEB);
  assert.equal(turnStatus(h, t2.id), "stopped");
  await waitFor(() => turnStatus(h, t3.id) === "done");
});

test("TurnControl.stop: quota_wait のターンを止める", async () => {
  h = makeHarness({ turns: [[START, { emit: { type: "error", kind: "quota", message: "limit", raw: {} } }]] });
  h.quota.onError = { retryDueAt: h.clock.now() + 3_600_000 };
  const { turn } = session(h, "やって");
  await waitFor(() => turnStatus(h, turn!.id) === "quota_wait");
  h.core.stop(turn!.id, "timer");
  assert.equal(turnStatus(h, turn!.id), "stopped");
});
