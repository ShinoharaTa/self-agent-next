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

// --json と --text に別々の出力を返す偽物
function exec(json: string, text = TEXT, code = 0) {
  const calls: string[][] = [];
  const fn: ProbeExec = async (cmd, args) => (calls.push([cmd, ...args]), { code, stdout: args.includes("--json") ? json : text });
  return { fn, calls };
}

test("probe: --json の loggedIn=true でサインイン済み、期限は --text から。モデルは呼ばない（auth status だけ）", async () => {
  const e = exec('{"loggedIn":true}');
  assert.deepEqual(await probeClaude(e.fn, "/x/claude", {}), { signedIn: true, expiresAt: Date.parse("2027-01-06T00:00:00Z") });
  assert.deepEqual(e.calls, [["/x/claude", "auth", "status", "--json"], ["/x/claude", "auth", "status", "--text"]]);
  assert.deepEqual(await probeClaude(exec('{"loggedIn":true}', "Login method: x\n").fn, "c", {}), { signedIn: true, expiresAt: null });
});

test("probe: 終了コードが 0 でも loggedIn が true でなければ未サインイン（false・無い・読めない・起こせない）", async () => {
  const OUT = { signedIn: false, expiresAt: null };
  for (const json of ['{"loggedIn":false}', "{}", "not json", '{"loggedIn":"true"}']) assert.deepEqual(await probeClaude(exec(json).fn, "c", {}), OUT, json);
  assert.deepEqual(await probeClaude(async () => { throw new Error("ENOENT"); }, "c", {}), OUT);
});
