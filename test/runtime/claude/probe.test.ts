import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSignInEnds, probeClaude, type ProbeExec } from "../../../src/runtime/claude/probe.ts";

const TEXT = "Login method: x\nSign-in ends: between 2027-01-06 and 2027-01-09 (2027-01-09T05:10:50.427Z)\n";

test("Sign-in ends: between A and B の早い方を期限にする", () => {
  assert.equal(parseSignInEnds(TEXT), Date.parse("2027-01-06T00:00:00Z"));
  assert.equal(parseSignInEnds("Sign-in ends: between 2027-02-03 and 2027-01-30\n"), Date.parse("2027-01-30T00:00:00Z"));
});

test("between が無ければ在る日時を読み、行が無ければ null", () => {
  assert.equal(parseSignInEnds("Sign-in ends: 2027-01-09T05:10:50.427Z\n"), Date.parse("2027-01-09T05:10:50.427Z"));
  assert.equal(parseSignInEnds("Login method: x\n"), null);
});

test("probe: 終了コード 0 でサインイン済み。違えば・起こせなければ未サインイン。モデルは呼ばない（auth status だけ）", async () => {
  const calls: string[][] = [];
  const ok: ProbeExec = async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, stdout: TEXT });
  assert.deepEqual(await probeClaude(ok, "/x/claude", {}), { signedIn: true, expiresAt: Date.parse("2027-01-06T00:00:00Z") });
  assert.deepEqual(calls, [["/x/claude", "auth", "status", "--text"]]);
  assert.deepEqual(await probeClaude(async () => ({ code: 1, stdout: "Not logged in" }), "c", {}), { signedIn: false, expiresAt: null });
  assert.deepEqual(await probeClaude(async () => { throw new Error("ENOENT"); }, "c", {}), { signedIn: false, expiresAt: null });
});
