// 口の unit を止める（src/os/doors.ts。D2a）。systemctl は偽。在る（LoadState=loaded）時だけ stop、無ければ何もしない。
import assert from "node:assert/strict";
import { test } from "node:test";
import { SystemdDoors } from "../../src/os/doors.ts";
import type { Exec } from "../../src/os/scope.ts";

function fakeExec(loaded: Record<string, string>, stopCode = 0): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = async (command, args) => {
    calls.push([command, ...args]);
    const unit = args.at(-1)!;
    if (args.includes("show")) return { code: 0, stdout: `${loaded[unit] ?? "not-found"}\n`, stderr: "" };
    return { code: stopCode, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

test("在る unit だけ止める。無ければ何もしない", async () => {
  const f = fakeExec({ "self-agent-next-discord.service": "loaded" });
  assert.deepEqual(await new SystemdDoors(f.exec, "/usr/bin/systemctl").stop(), { stopped: ["self-agent-next-discord.service"], failed: [] });
  assert.deepEqual(f.calls.filter((c) => c.includes("stop")), [["/usr/bin/systemctl", "--user", "stop", "--", "self-agent-next-discord.service"]]);
  const none = fakeExec({});
  assert.deepEqual(await new SystemdDoors(none.exec, "/usr/bin/systemctl").stop(), { stopped: [], failed: [] });
  assert.equal(none.calls.filter((c) => c.includes("stop")).length, 0);
});

test("止められない・systemctl が走らない → failed に載せ、投げない", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = fakeExec({ "self-agent-next-hand.service": "loaded" }, 1);
  assert.deepEqual(await new SystemdDoors(f.exec, "/usr/bin/systemctl").stop(), { stopped: [], failed: ["self-agent-next-hand.service"] });
  const broken = new SystemdDoors(async () => { throw new Error("ENOENT"); }, "/usr/bin/systemctl");
  assert.deepEqual(await broken.stop(), { stopped: [], failed: ["self-agent-next-discord.service", "self-agent-next-hand.service"] });
});

test("systemctl が無ければ、止められない物として failed に載せる（名前では引かない）", async (t) => {
  t.mock.method(console, "error", () => {});
  const f = fakeExec({ "self-agent-next-discord.service": "loaded" });
  assert.deepEqual(await new SystemdDoors(f.exec, null).stop(), { stopped: [], failed: ["self-agent-next-discord.service", "self-agent-next-hand.service"] });
  assert.equal(f.calls.length, 0);
});
