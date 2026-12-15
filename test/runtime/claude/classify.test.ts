import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type ResultLike, type TurnFacts } from "../../../src/runtime/claude/classify.ts";

// SDK の生の形（docs/design/m1-core.md §3.3 の表の各行）。
const success = (extra: Partial<ResultLike> = {}): ResultLike => ({ subtype: "success", is_error: false, result: "済", ...extra });
const apiError = (extra: Partial<ResultLike> = {}): ResultLike => ({ subtype: "success", is_error: true, result: "API Error", ...extra });
const facts = (f: Partial<TurnFacts>): TurnFacts => ({ cancelled: false, result: null, assistantErrors: [], ...f });
const kind = (f: Partial<TurnFacts>) => classify(facts(f)).kind;

test("成功: subtype=success・is_error=false は ok", () => {
  assert.equal(kind({ result: success() }), "ok");
});

test("stopped: cancel の後の終わり・aborted_streaming / aborted_tools・終了コード 143 / SIGTERM で投げた", () => {
  assert.equal(kind({ cancelled: true, result: apiError({ terminal_reason: "aborted_streaming" }) }), "stopped");
  assert.equal(kind({ cancelled: true, thrown: new Error("Claude Code process exited with code 1") }), "stopped");
  assert.equal(kind({ result: { subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_tools" } }), "stopped");
  assert.equal(kind({ thrown: new Error("Claude Code process exited with code 143") }), "stopped");
  assert.equal(kind({ thrown: new Error("Claude Code process terminated by signal SIGTERM") }), "stopped");
});

test("quota: is_error=true で、rejected・assistant の rate_limit・terminal_reason のどれか。resetsAt はそのターンの rejected の値", () => {
  const r1 = classify(facts({ result: apiError(), rejectedResetsAt: 1_797_508_800_000 }));
  assert.deepEqual([r1.kind, r1.kind !== "ok" && r1.resetsAt], ["quota", 1_797_508_800_000]);
  const r2 = classify(facts({ result: apiError(), assistantErrors: ["rate_limit"] }));
  assert.deepEqual([r2.kind, r2.kind !== "ok" && r2.resetsAt], ["quota", null]);
  for (const reason of ["blocking_limit", "five_hour_line_reached", "rapid_refill_breaker"]) {
    assert.equal(kind({ result: apiError({ terminal_reason: reason }) }), "quota", reason);
  }
  // is_error=false なら、rejected を見ていても成功
  assert.equal(kind({ result: success(), rejectedResetsAt: 1 }), "ok");
});

test("auth: assistant の認証系の error・起動の失敗のサインイン系", () => {
  for (const e of ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error"]) {
    assert.equal(kind({ result: apiError(), assistantErrors: [e] }), "auth", e);
  }
  assert.equal(kind({ result: { subtype: "error_during_execution", is_error: true, errors: ["x"], startup_failure_reason: "org_signin_ended" } }), "auth");
});

test("crashed: ほかの形で投げた（SIGKILL・ほかの終了コード）・result 無しで終わった", () => {
  assert.equal(kind({ thrown: new Error("Claude Code process exited with code 1") }), "crashed");
  assert.equal(kind({ thrown: new Error("Claude Code process terminated by signal SIGKILL") }), "crashed");
  assert.equal(kind({}), "crashed");
});

test("runtime: error_during_execution・error_max_turns・error_max_structured_output_retries・api_error 等・assistant の overloaded 等", () => {
  for (const subtype of ["error_during_execution", "error_max_turns", "error_max_structured_output_retries"]) {
    assert.equal(kind({ result: { subtype, is_error: true, errors: [] } }), "runtime", subtype);
  }
  for (const reason of ["api_error", "model_error", "prompt_too_long"]) {
    assert.equal(kind({ result: apiError({ terminal_reason: reason }) }), "runtime", reason);
  }
  for (const e of ["overloaded", "server_error", "invalid_request", "model_not_found", "max_output_tokens"]) {
    assert.equal(kind({ result: apiError(), assistantErrors: [e] }), "runtime", e);
  }
});

test("unknown: 上のどれでもない is_error=true（budget_exhausted・error_max_budget_usd を含む）。生の形を raw に入れる", () => {
  const raw = { subtype: "error_max_budget_usd", is_error: true, errors: ["budget"] };
  const out = classify(facts({ result: raw })) as { kind: string; raw: unknown; message: string };
  assert.equal(out.kind, "unknown");
  assert.equal(out.raw, raw);
  assert.equal(out.message, "budget");
  assert.equal(kind({ result: apiError({ terminal_reason: "budget_exhausted" }) }), "unknown");
});

test("上から順に当てる: quota は auth より先・stopped は何より先", () => {
  assert.equal(kind({ result: apiError(), assistantErrors: ["authentication_failed", "rate_limit"] }), "quota");
  assert.equal(kind({ cancelled: true, result: apiError(), rejectedResetsAt: 1 }), "stopped");
});
