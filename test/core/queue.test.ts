import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { FakeRuntime } from "../../src/runtime/fake.ts";
import { makeHarness, okTurn, turnStatus, USAGE, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

test("同じプロジェクト（同じ cwd）の 2 つ目のターンは queued で、1 つ目が終わると始まる", async () => {
  h = makeHarness({
    turns: [
      [{ emit: { type: "started", conversationId: "c1" } }, { sleep: 1000 }, { emit: { type: "result", conversationId: "c1", usage: USAGE } }],
      okTurn("c2"),
    ],
  });
  const a = h.core.createSession({ projectId: h.project.id, text: "一つ目" }, WEB);
  const b = h.core.createSession({ projectId: h.project.id, text: "二つ目" }, WEB);
  await waitFor(() => turnStatus(h, a.turn!.id) === "running");
  assert.equal(turnStatus(h, b.turn!.id), "queued");
  assert.equal(h.core.view(b.session.id).detail, "queued");
  await waitFor(() => h.clock.pending() === 1, "sleep");
  h.clock.advance(1000);
  await waitFor(() => turnStatus(h, a.turn!.id) === "done");
  await waitFor(() => turnStatus(h, b.turn!.id) === "done");
  assert.equal((h.runtime as FakeRuntime).specs.length, 2);
});

test("別のプロジェクトは待たない", async () => {
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { hang: true }], okTurn("c2")] });
  const other = h.addProject("other");
  const a = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  const b = h.core.createSession({ projectId: other.id, text: "b" }, WEB);
  await waitFor(() => turnStatus(h, b.turn!.id) === "done");
  assert.equal(turnStatus(h, a.turn!.id), "running");
});

test("止めて空いても次が始まり、古い順", async () => {
  h = makeHarness({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, { hang: true }], okTurn("c2"), okTurn("c3")] });
  const a = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  const b = h.core.createSession({ projectId: h.project.id, text: "b" }, WEB);
  h.clock.advance(1);
  const c = h.core.createSession({ projectId: h.project.id, text: "c" }, WEB);
  await waitFor(() => turnStatus(h, a.turn!.id) === "running");
  await h.core.stopSession(a.session.id, WEB);
  await waitFor(() => turnStatus(h, c.turn!.id) === "done");
  const order = (h.runtime as FakeRuntime).specs.map((s) => s.turnId);
  assert.deepEqual(order, [a.turn!.id, b.turn!.id, c.turn!.id]);
});
