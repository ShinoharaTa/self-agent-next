// ターンの終わり方を ErrorKind に振り分ける（docs/design/m1-core.md §3.3 の表）。純関数。上から順に当てる。
// result の subtype だけでは決めない（API のエラーで終わったターンも subtype=success・is_error=true で来る）。
import type { ErrorKind } from "../types.ts";

// SDK の result の、ここで見る所だけ（テストでは生の形をそのまま渡す）。
export type ResultLike = {
  subtype: string;
  is_error: boolean;
  result?: string;
  errors?: string[];
  terminal_reason?: string;
  startup_failure_reason?: string;
};

export type TurnFacts = {
  cancelled: boolean;                 // cancel の後の終わり
  result: ResultLike | null;          // そのターンの result（無ければ null）
  thrown?: unknown;                   // query が投げた物（投げていなければ undefined）
  rejectedResetsAt?: number | null;   // そのターンの rate_limit_event の status=rejected の resetsAt（ms）。rejected が無ければ undefined
  assistantErrors: string[];          // そのターンの assistant の error
};

export type Outcome = { kind: "ok" } | { kind: ErrorKind; message: string; resetsAt?: number | null; raw: unknown };

const ABORTED = new Set(["aborted_streaming", "aborted_tools"]);
const QUOTA_REASON = new Set(["blocking_limit", "five_hour_line_reached", "rapid_refill_breaker"]);
const AUTH_ERROR = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "billing_error"]);
// 起動の失敗のうち、サインインし直す・同意し直す事で直る物。
const SIGNIN_STARTUP = new Set(["org_signin_ended", "gateway_signin_required", "gateway_access_denied", "consumer_terms_accept_on_web", "consumer_terms_review_in_terminal"]);
const RUNTIME_SUBTYPE = new Set(["error_during_execution", "error_max_turns", "error_max_structured_output_retries"]);
const RUNTIME_REASON = new Set(["api_error", "model_error", "prompt_too_long"]);
const RUNTIME_ERROR = new Set(["overloaded", "server_error", "invalid_request", "model_not_found", "max_output_tokens"]);

const thrownMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
// 子が SIGTERM で終わった（scope を止めた）時の投げ方。m0 #11 の 2: 「Claude Code process exited with code 143」
const stoppedThrow = (e: unknown) => /\bcode 143\b|\bSIGTERM\b/.test(thrownMessage(e)) || (e instanceof Error && e.name === "AbortError");

function message(f: TurnFacts): string {
  const r = f.result;
  if (r) return (r.result && r.result.trim()) || r.errors?.join("; ") || r.terminal_reason || r.subtype;
  if (f.thrown !== undefined) return thrownMessage(f.thrown);
  return "result が来ないまま終わった";
}

export function classify(f: TurnFacts): Outcome {
  const r = f.result;
  const raw = r ?? (f.thrown !== undefined ? { thrown: thrownMessage(f.thrown) } : null);
  const err = (kind: ErrorKind, extra: { resetsAt?: number | null } = {}): Outcome => ({ kind, message: message(f), ...extra, raw });

  if (f.cancelled || (f.thrown !== undefined && stoppedThrow(f.thrown)) || (r && r.terminal_reason && ABORTED.has(r.terminal_reason))) return err("stopped");
  if (r && r.subtype === "success" && !r.is_error) return { kind: "ok" };
  if (r && r.is_error && (f.rejectedResetsAt !== undefined || f.assistantErrors.includes("rate_limit") || (r.terminal_reason !== undefined && QUOTA_REASON.has(r.terminal_reason)))) {
    return err("quota", { resetsAt: f.rejectedResetsAt ?? null });
  }
  if (f.assistantErrors.some((e) => AUTH_ERROR.has(e)) || (r?.startup_failure_reason !== undefined && SIGNIN_STARTUP.has(r.startup_failure_reason))) return err("auth");
  if (f.thrown !== undefined || !r) return err("crashed");
  if (RUNTIME_SUBTYPE.has(r.subtype) || (r.terminal_reason !== undefined && RUNTIME_REASON.has(r.terminal_reason)) || f.assistantErrors.some((e) => RUNTIME_ERROR.has(e))) {
    return err("runtime");
  }
  return err("unknown");
}
