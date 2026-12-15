import assert from "node:assert/strict";
import { test } from "node:test";
import { createBus } from "../../src/core/bus.ts";
import type { BusEvent } from "../../src/ports.ts";

test("聞き手が投げても、ほかの聞き手に届く。外した聞き手には届かない", (t) => {
  t.mock.method(console, "error", () => {});
  const bus = createBus();
  const got: BusEvent[] = [];
  bus.on(() => { throw new Error("boom"); });
  const off = bus.on((e) => got.push(e));
  bus.emit({ type: "session", sessionId: "s1" });
  off();
  bus.emit({ type: "session", sessionId: "s2" });
  assert.deepEqual(got, [{ type: "session", sessionId: "s1" }]);
});
