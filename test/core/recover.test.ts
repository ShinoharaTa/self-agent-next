// S6: ターンの途中で core を捨てて同じ DB で起こし直す。
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CONTINUE_TEXT } from "../../src/core/sessions.ts";
import type { FakeRuntime } from "../../src/runtime/fake.ts";
import { makeHarness, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

test("running → interrupted: 起こし直すと中断になり、scope を止め、［続ける］で同じ会話のターンが出来る", async () => {
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { hang: true }]] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "長い作業" }, WEB);
  await waitFor(() => (h.db.prepare("SELECT conversation_id FROM sessions WHERE id = ?").get(s.id) as { conversation_id: string | null }).conversation_id === "c1");

  h = await h.reboot({ turns: [okTurn("c1")] });
  const mine = `san-${h.serverId}-${turn!.id}.scope`;
  h.scopes.units = [mine, "san-svother-t1.scope", "user.slice"];
  assert.deepEqual(await h.core.start(), [turn!.id]);
  assert.equal(turnStatus(h, turn!.id), "interrupted");
  assert.deepEqual(h.scopes.stopped, [mine]);
  const v = h.core.view(s.id);
  assert.deepEqual([v.status, v.display, v.detail], ["interrupted", "your_turn", "interrupted"]);
  assert.equal((h.runtime as FakeRuntime).specs.length, 0, "自動では続けない");

  const t2 = h.core.continue(s.id, WEB);
  await waitFor(() => turnStatus(h, t2.id) === "done");
  const spec = (h.runtime as FakeRuntime).specs[0]!;
  assert.equal(spec.conversationId, "c1");
  assert.match(spec.prompt, new RegExp(`\\n${CONTINUE_TEXT}$`));
  assert.equal((h.db.prepare("SELECT handled_at FROM notices WHERE kind = 'interrupted'").get() as { handled_at: number | null }).handled_at !== null, true);
});

test("waiting_approval → interrupted: pending の承認は cancelled", async () => {
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: {} } }, { hang: true }]] });
  h.gate.mode = "pending";
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  h = await h.reboot({ turns: [okTurn("c1")] });
  await h.core.start();
  assert.equal(turnStatus(h, turn!.id), "interrupted");
  assert.equal((h.db.prepare("SELECT status FROM approvals WHERE turn_id = ?").get(turn!.id) as { status: string }).status, "cancelled");
});

test("started の前に中断した物は、［続ける］で元の prompt の新しい会話になる", async () => {
  h = makeHarness({ turns: [[{ hang: true }]] });
  const { session: s, turn } = h.core.createSession({ projectId: h.project.id, text: "元の頼み" }, WEB);
  await waitFor(() => (h.runtime as FakeRuntime).specs.length === 1);
  h = await h.reboot({ turns: [okTurn("c9")] });
  await h.core.start();
  assert.equal(turnStatus(h, turn!.id), "interrupted");
  const t2 = h.core.continue(s.id, WEB);
  await waitFor(() => turnStatus(h, t2.id) === "done");
  const spec = (h.runtime as FakeRuntime).specs[0]!;
  assert.equal(spec.conversationId, null);
  assert.match(spec.prompt, /\n元の頼み$/);
});

test("queued は再起動をまたいで残り、起動時に始まる。今の起動のターンは倒さない", async () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  h.quota.blocked = h.clock.now() + 60_000;
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  h = await h.reboot({ turns: [okTurn("c1")] });
  assert.deepEqual(await h.core.start(), []);
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  assert.equal((h.db.prepare("SELECT owner_boot FROM turns WHERE id = ?").get(turn!.id) as { owner_boot: string }).owner_boot, h.bootId);
  assert.deepEqual(await h.core.start(), []);
});
