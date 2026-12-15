// G3: 指紋を変えた基盤で、変わるセッションの数を返す。
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { makeHarness, okTurn, turnStatus, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

test("cache-check: 同じ版なら 0、指紋を変えた基盤では記録の在るセッションが全部変わる", async () => {
  h = makeHarness({ turns: [okTurn("c1"), okTurn("c2")], fingerprint: "v1" });
  const other = h.addProject("other");
  const a = h.core.createSession({ projectId: h.project.id, title: "A", text: "a" }, WEB);
  const b = h.core.createSession({ projectId: other.id, title: "B", text: "b" }, WEB);
  h.core.createSession({ projectId: h.project.id, title: "まだ走っていない" }, WEB);
  await waitFor(() => turnStatus(h, a.turn!.id) === "done" && turnStatus(h, b.turn!.id) === "done");
  assert.deepEqual(h.core.cacheCheck(), { total: 2, changed: 0, sessions: [] });

  h = await h.reboot({ turns: [okTurn("c3")], fingerprint: "v2" });
  const r = h.core.cacheCheck();
  assert.equal(r.total, 2);
  assert.equal(r.changed, 2);
  assert.deepEqual(r.sessions.map((s) => s.title).sort(), ["A", "B"]);

  // 新しい版で走らせたセッションは変わらない側に移る
  const t = h.core.send(a.session.id, "again", WEB);
  await waitFor(() => turnStatus(h, t.id) === "done");
  assert.deepEqual(h.core.cacheCheck(), { total: 2, changed: 1, sessions: [{ id: b.session.id, title: "B" }] });
});
