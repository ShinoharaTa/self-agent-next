import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ackNotice, createNotice, handleApprovalNotice } from "../../src/core/notices.ts";
import { makeHarness, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

test("同じ dedupe_key では 2 度作らない", () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  const id = createNotice(h.core.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:2026-12-15", body: "6 日後に切れる" });
  assert.ok(id);
  assert.equal(createNotice(h.core.ctx, { kind: "signin_expiry", dedupeKey: "signin:claude:2026-12-15", body: "もう一度" }), null);
  assert.equal(h.events.filter((e) => e.type === "notice.created").length, 1);
});

test("［片付ける］: 無い → 404、pending の承認の行 → 409、決まれば片付く", async () => {
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: {} } }, { hang: true }]] });
  h.gate.mode = "pending";
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  const a = h.db.prepare("SELECT id FROM approvals WHERE turn_id = ?").get(turn!.id) as { id: string };
  const n = createNotice(h.core.ctx, { kind: "approval", sessionId: s.id, turnId: turn!.id, approvalId: a.id, dedupeKey: `approval:${a.id}`, body: "Bash" })!;
  assert.equal(h.core.view(s.id).detail, "approval");
  assert.throws(() => ackNotice(h.core.ctx, "n-none"), { status: 404 });
  assert.throws(() => ackNotice(h.core.ctx, n), { status: 409, code: "approval_pending" });
  h.gate.decide(a.id, "allow");
  assert.equal(handleApprovalNotice(h.core.ctx, a.id), 1);
  assert.equal(h.core.view(s.id).display, "running");
  await h.core.stopSession(s.id, WEB);
});

test("時間切れの承認は detail=expired で、［片付ける］で消える", () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  h.quota.blocked = h.clock.now() + 60_000;
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  h.db.prepare(
    `INSERT INTO approvals (id, server_id, session_id, turn_id, request_id, kind, tool, input, summary, rule, status, expires_at, created_at)
     VALUES ('a1', ?, ?, ?, 'r1', 'permission', 'Bash', '{}', 'Bash', 'fake', 'expired', 0, 0)`,
  ).run(h.serverId, s.id, turn!.id);
  const n = createNotice(h.core.ctx, { kind: "approval", sessionId: s.id, approvalId: "a1", dedupeKey: "approval:a1", body: "Bash" })!;
  assert.deepEqual([h.core.view(s.id).display, h.core.view(s.id).detail], ["your_turn", "expired"]);
  ackNotice(h.core.ctx, n);
  assert.equal(h.core.view(s.id).display, "running");
});
