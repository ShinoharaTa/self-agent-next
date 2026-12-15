import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createBus } from "../../src/core/bus.ts";
import { audit } from "../../src/core/audit.ts";
import { appendLine, createCtx, ensureServer } from "../../src/core/store.ts";
import type { BusEvent } from "../../src/ports.ts";
import { createFakeClock } from "../helpers/fake-clock.ts";
import { openTmpDb, type TmpDb } from "../helpers/tmp-db.ts";

let tmp: TmpDb;
afterEach(() => tmp?.close());

function setup() {
  tmp = openTmpDb();
  const clock = createFakeClock(1000);
  const bus = createBus();
  const got: BusEvent[] = [];
  bus.on((e) => got.push(e));
  const serverId = ensureServer(tmp.db, "n100", clock.now());
  tmp.db.prepare("INSERT INTO projects (id, server_id, name, path, created_at) VALUES ('p1', ?, 'p', '/w', 0)").run(serverId);
  tmp.db.prepare("INSERT INTO sessions (id, server_id, project_id, runtime, title, status_at, created_at) VALUES ('s1', ?, 'p1', 'fake', 't', 0, 0)").run(serverId);
  return { ctx: createCtx(tmp.db, clock, bus, serverId), got, serverId };
}

test("自分の Server の行は 1 つだけで、2 度目は同じ id を返し名前を合わせる", () => {
  const { serverId } = setup();
  assert.equal(ensureServer(tmp.db, "renamed", 2000), serverId);
  const rows = tmp.db.prepare("SELECT id, name FROM servers").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ id: serverId, name: "renamed" }]);
});

test("トランザクションの中の出来事は確定の後に流れ、取り消せば流れない", () => {
  const { ctx, got } = setup();
  ctx.tx(() => {
    appendLine(ctx, "s1", null, "system", { text: "a" });
    assert.equal(got.length, 0);
  });
  assert.equal(got.length, 1);
  assert.throws(() => ctx.tx(() => {
    appendLine(ctx, "s1", null, "system", { text: "b" });
    throw new Error("やめる");
  }));
  assert.equal(got.length, 1);
  assert.equal((tmp.db.prepare("SELECT COUNT(*) AS n FROM lines").get() as { n: number }).n, 1);
});

test("監査の行に via・device・detail が残る", () => {
  const { ctx, serverId } = setup();
  audit(ctx, { via: "cli" }, "session.stop", "s1", { reason: "x" });
  const r = tmp.db.prepare("SELECT server_id, at, via, device_id, action, target, detail FROM audit").get() as Record<string, unknown>;
  assert.deepEqual({ ...r }, { server_id: serverId, at: 1000, via: "cli", device_id: null, action: "session.stop", target: "s1", detail: '{"reason":"x"}' });
});
