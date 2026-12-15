import assert from "node:assert/strict";
import { test } from "node:test";
import { scopeCommand, SystemdScopes, type Exec, type ExecResult } from "../../src/os/scope.ts";

function fakeExec(reply: ExecResult) {
  const calls: string[][] = [];
  const exec: Exec = async (cmd, args) => (calls.push([cmd, ...args]), reply);
  return { exec, calls };
}

test("scopeCommand: systemd-run --user --scope --unit=… で始まり、上限を付けて命令を後ろに置く", () => {
  const c = scopeCommand("san-sv1-t1.scope", { memoryMax: "2G", tasksMax: 256 }, "/x/claude", ["--a", "b"]);
  assert.equal(c.command, "systemd-run");
  assert.deepEqual(c.args.slice(0, 3), ["--user", "--scope", "--unit=san-sv1-t1.scope"]);
  assert.ok(c.args.includes("MemoryMax=2G") && c.args.includes("TasksMax=256"));
  assert.deepEqual(c.args.slice(c.args.indexOf("--")), ["--", "/x/claude", "--a", "b"]);
});

test("list: 接頭辞の付いた生きている scope の名前だけを返す", async () => {
  const { exec, calls } = fakeExec({
    code: 0, stderr: "",
    stdout: "san-sv1-t1.scope loaded active running x\nsan-sv1-t2.scope loaded failed failed x\nsan-sv1-t3.scope loaded deactivating stop-sigterm x\nother.scope loaded active running x\n",
  });
  assert.deepEqual(await new SystemdScopes(exec).list("san-sv1-"), ["san-sv1-t1.scope", "san-sv1-t3.scope"]);
  assert.deepEqual(calls[0]!.slice(0, 3), ["systemctl", "--user", "list-units"]);
  assert.equal(calls[0]!.at(-1), "san-sv1-*");
});

test("stop: systemctl --user stop。無い unit（終了コード 5）は何もしない。ほかの失敗は投げる", async () => {
  const ok = fakeExec({ code: 0, stdout: "", stderr: "" });
  await new SystemdScopes(ok.exec).stop("san-sv1-t1.scope");
  assert.deepEqual(ok.calls, [["systemctl", "--user", "stop", "--", "san-sv1-t1.scope"]]);
  await new SystemdScopes(fakeExec({ code: 5, stdout: "", stderr: "Unit not loaded." }).exec).stop("san-sv1-t1.scope");
  await assert.rejects(new SystemdScopes(fakeExec({ code: 1, stdout: "", stderr: "Access denied" }).exec).stop("san-x.scope"), /終了コード 1/);
});

test("形の外の名前と接頭辞は、systemctl を呼ばずに投げる（glob の * や空で他の scope を止めない）", async () => {
  const { exec, calls } = fakeExec({ code: 0, stdout: "", stderr: "" });
  const s = new SystemdScopes(exec);
  for (const unit of ["*", "", "san-*.scope", "san-sv1-t1", "other.scope", "san-SV1-t1.scope", "san-a.scope x"]) {
    await assert.rejects(s.stop(unit), /形でない/, unit);
    assert.throws(() => scopeCommand(unit, { memoryMax: "2G", tasksMax: 1 }, "c", []), /形でない/, unit);
  }
  for (const prefix of ["", "*", "san-", "san-*", "san-sv1", "x-sv1-"]) await assert.rejects(s.list(prefix), /形でない/, prefix);
  assert.equal(calls.length, 0);
});
