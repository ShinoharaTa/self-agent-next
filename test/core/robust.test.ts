// 基盤・台帳・順番待ちのどこかが投げても、プロセスを落とさず（未処理の拒否を出さず）そのターンだけを失敗にする。
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, beforeEach, test } from "node:test";
import { FakeRuntime, type FakeStep } from "../../src/runtime/fake.ts";
import type { Runtime } from "../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { FakeScopes, makeHarness, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
let rejections: unknown[] = [];
const onRejection = (e: unknown) => { rejections.push(e); };
beforeEach(() => { rejections = []; process.on("unhandledRejection", onRejection); });
afterEach(async () => {
  for (let i = 0; i < 20; i++) await tick();
  process.off("unhandledRejection", onRejection);
  h?.close();
  assert.deepEqual(rejections, [], "未処理の拒否");
});

const START: FakeStep = { emit: { type: "started", conversationId: "c1" } };
const clock0 = (): FakeClock => createFakeClock(Date.UTC(2026, 11, 15, 7, 40));

// FakeRuntime の一部を差し替える。
function wrap(fake: FakeRuntime, over: Partial<Runtime>): Runtime {
  return {
    id: fake.id, caps: fake.caps, probe: () => fake.probe(), fingerprint: (s) => fake.fingerprint(s),
    run: (s) => fake.run(s), answer: (t, a) => fake.answer(t, a), cancel: (t) => fake.cancel(t), ...over,
  };
}

test("基盤の answer が投げると、そのターンは failed で、基盤を止めて scope も止める", async () => {
  const clock = clock0();
  const fake = new FakeRuntime({ turns: [[START, { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: {} } }, { waitAnswer: "r1", allow: [], deny: [] }]] }, clock);
  h = makeHarness({ turns: [] }, { clock, runtime: wrap(fake, { answer: () => { throw new Error("子が居ない"); } }) });
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);   // Gate は「全部 deny」
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  await waitFor(() => h.scopes.stopped.length === 1, "scope の停止");
  const t = h.db.prepare("SELECT error_kind, error_raw FROM turns WHERE id = ?").get(turn!.id) as { error_kind: string; error_raw: string };
  assert.deepEqual([t.error_kind, JSON.parse(t.error_raw)], ["crashed", { message: "子が居ない" }]);
});

test("基盤の cancel が断っても（TurnControl.stop）落ちず、ターンは stopped", async () => {
  const clock = clock0();
  const fake = new FakeRuntime({ turns: [[START, { hang: true }]] }, clock);
  h = makeHarness({ turns: [] }, { clock, runtime: wrap(fake, { cancel: async () => { throw new Error("cancel できない"); } }) });
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => fake.specs.length === 1);
  h.core.stop(turn!.id, "web");
  assert.equal(turnStatus(h, turn!.id), "stopped");
  await fake.cancel(turn!.id);   // 後片付け（偽の基盤の反復を終わらせる）
});

test("プロジェクトの policy が壊れていると、そのターンは failed で scope も止める", async () => {
  h = makeHarness({ turns: [okTurn("c1")] });
  h.db.prepare("UPDATE projects SET policy = '{' WHERE id = ?").run(h.project.id);
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "failed");
  await waitFor(() => h.scopes.stopped.includes(`san-${h.serverId}-${turn!.id}.scope`), "scope の停止");
  assert.equal((h.runtime as FakeRuntime).specs.length, 0);
});

test("順番待ちで 1 件の開始が投げても、そのターンだけ failed で、ほかは始まる", async () => {
  const clock = clock0();
  const fake = new FakeRuntime({ turns: [okTurn("c2")] }, clock);
  let calls = 0;
  h = makeHarness({ turns: [] }, { clock, runtime: wrap(fake, { fingerprint: () => { if (calls++ === 0) throw new Error("指紋が出せない"); return "fp"; } }) });
  const other = h.addProject("other");
  h.quota.blocked = clock.now() + 1000;
  const a = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  const b = h.core.createSession({ projectId: other.id, text: "b" }, WEB);
  h.quota.blocked = null;
  clock.advance(1000);
  assert.equal(turnStatus(h, a.turn!.id), "failed");
  await waitFor(() => turnStatus(h, b.turn!.id) === "done");
});

test("同じ cwd: 前のターンの scope を止め終えるまで、次は始めない", async () => {
  h = makeHarness({ turns: [[START, { hang: true }], okTurn("c2"), okTurn("c3")] });
  const { promise: hold, resolve: release } = Promise.withResolvers<void>();
  const slow = new FakeScopes();
  slow.stop = async (unit) => { await hold; slow.stopped.push(unit); };
  // 差し替えた Scopes で core を起こし直す
  h = await h.reboot({ turns: [[START, { hang: true }], okTurn("c2"), okTurn("c3")] }, { scopes: slow });
  await h.core.start();
  const a = h.core.createSession({ projectId: h.project.id, text: "a" }, WEB);
  const b = h.core.createSession({ projectId: h.project.id, text: "b" }, WEB);
  await waitFor(() => (h.runtime as FakeRuntime).specs.length === 1);
  await h.core.stopSession(a.session.id, WEB);
  for (let i = 0; i < 20; i++) await tick();
  h.core.createSession({ projectId: h.addProject("other").id, text: "c" }, WEB);   // 別の所から pump が回る
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(turnStatus(h, a.turn!.id), "stopped");
  assert.equal(turnStatus(h, b.turn!.id), "queued");
  release();
  await waitFor(() => turnStatus(h, b.turn!.id) === "done");
});
