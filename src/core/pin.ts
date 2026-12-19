// PIN（docs/design/discord.md §6 の PIN・§3.3 の 2 段・§8 の D8）。Discord から危険の印の付いた承認を許す時の 2 段目。
// 決めるのはオーナーが CLI で（`san pin set`。普通のシェルからだけ。経路の段で断る）。Server は台帳の servers に scrypt（塩付き）の値だけを持つ。
// 照合は A18（via=discord・危険の印の allow）で gate のトランザクションの中から。値は時間の差が出ない比べ方（timingSafeEqual）。
// 違えた数: カード 1 枚（承認 1 つ）で 3 回 → その承認は Discord から許せない。続けて 5 回 → Discord からの危険の許しを閉じる
// （閉じている間は正しい PIN でも 403。開けるのは CLI の `san pin unlock` か `san pin set`）。数は台帳に持ち、再起動で戻らない。成功で 0。
// PIN の値は audit・誤りの文・ログのどこにも書かない（audit は成否と数だけ）。
// 知らせ（notices の kind 'pin'。口が #右腕 に流し、san inbox にも出る）は Server がここで作る（口を通さず A18 を叩かれても出る）:
// 違えるたび・閉じた時・前回の成功から違いが在った後に許した時。閉じた後・未設定の断りの audit は、同じ承認・同じ理由で 1 分に 1 行まで。
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { newId } from "../lib/id.ts";
import { audit, type Actor } from "./audit.ts";
import { createNotice } from "./notices.ts";
import { CoreError, type Ctx } from "./store.ts";

export const PIN_FAILS_MAX = 5;        // 続けて違えたら閉じる
export const PIN_CARD_FAILS_MAX = 3;   // カード 1 枚で違えてよい数
export const PIN_MIN_DIGITS = 6;       // 数字だけなら 6 桁から
export const PIN_MIN_CHARS = 8;        // 数字だけでなければ 8 字から
export const PIN_MAX = 64;             // 字数の上限（modal の入力の上限と同じ）
// scrypt の値の作り方（N=2^15・r=8 で 32 MiB ほど・N100 で 100 ms ほど）。台帳に一緒に持つので、後で変えても前の値を照合できる
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, len: 32 } as const;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export type PinState = "unset" | "set" | "locked";
export type PinStatus = { state: PinState; fails: number; fails_max: number; card_fails_max: number; set_at: number | null; locked_at: number | null };
export type PinRefusal = { code: string; message: string };
export const PIN_LOCKED_NOTICE = `PIN を ${PIN_FAILS_MAX} 回違えたので、Discord からの危険の許しを閉じた。CLI で開ける（san pin unlock）`;
const AUDIT_QUIET_MS = 60_000;   // 閉じた後・未設定・カードで閉じた後の断りの audit の間（同じ承認・同じ理由は 1 分に 1 行）
const QUIET = new Set(["pin_unset", "pin_locked", "pin_card_closed"]);   // pin_card_closed は D11（親の宿題）

type Row = { pin_hash: string | null; pin_salt: string | null; pin_params: string | null; pin_set_at: number | null; pin_fails: number; pin_locked_at: number | null };
type Params = { N: number; r: number; p: number; len: number };

function row(ctx: Ctx): Row {
  return ctx.db.prepare("SELECT pin_hash, pin_salt, pin_params, pin_set_at, pin_fails, pin_locked_at FROM servers WHERE id = ?").get(ctx.serverId) as Row;
}

function derive(pin: string, salt: Buffer, p: Params): Buffer {
  return scryptSync(pin.normalize("NFC"), salt, p.len, { N: p.N, r: p.r, p: p.p, maxmem: 128 * p.N * p.r * 2 });
}

// PIN の形の問題（無ければ null）。6 桁以上の数字か 8 字以上（数字だけでない物）。64 字まで・制御文字なし・前後の空白なし。値は文に入れない
export function pinProblem(pin: unknown): string | null {
  if (typeof pin !== "string") return "PIN は文字列";
  const n = [...pin].length;
  if (n > PIN_MAX) return `PIN は ${PIN_MAX} 字まで`;
  if (CONTROL.test(pin)) return "PIN に制御文字を入れられない";
  if (pin.trim() !== pin) return "PIN の前後に空白を入れられない";
  if (/^[0-9]+$/.test(pin)) return n >= PIN_MIN_DIGITS ? null : `数字だけの PIN は ${PIN_MIN_DIGITS} 桁から`;
  return n >= PIN_MIN_CHARS ? null : `数字だけでない PIN は ${PIN_MIN_CHARS} 字から`;
}

export function pinState(ctx: Ctx): PinState {
  const r = row(ctx);
  return r.pin_hash === null ? "unset" : r.pin_locked_at !== null ? "locked" : "set";
}

export function pinStatus(ctx: Ctx): PinStatus {
  const r = row(ctx);
  return {
    state: r.pin_hash === null ? "unset" : r.pin_locked_at !== null ? "locked" : "set",
    fails: r.pin_fails, fails_max: PIN_FAILS_MAX, card_fails_max: PIN_CARD_FAILS_MAX, set_at: r.pin_set_at, locked_at: r.pin_locked_at,
  };
}

// 決める（決め直す）。違えた数を 0 に・閉じていれば開ける。audit は pin.set（値は残さない）
export function setPin(ctx: Ctx, pin: string, actor: Actor): void {
  const problem = pinProblem(pin);
  if (problem) throw new CoreError(422, "invalid_pin", problem);
  const salt = randomBytes(16);
  const hash = derive(pin, salt, SCRYPT).toString("hex");
  ctx.tx(() => {
    ctx.db.prepare("UPDATE servers SET pin_hash = ?, pin_salt = ?, pin_params = ?, pin_set_at = ?, pin_fails = 0, pin_locked_at = NULL WHERE id = ?")
      .run(hash, salt.toString("hex"), JSON.stringify(SCRYPT), ctx.clock.now(), ctx.serverId);
    audit(ctx, actor, "pin.set", ctx.serverId);
  });
}

// 消す（未設定に戻す = Discord から危険の印は許せない）。audit は pin.clear
export function clearPin(ctx: Ctx, actor: Actor): void {
  ctx.tx(() => {
    ctx.db.prepare("UPDATE servers SET pin_hash = NULL, pin_salt = NULL, pin_params = NULL, pin_set_at = NULL, pin_fails = 0, pin_locked_at = NULL WHERE id = ?")
      .run(ctx.serverId);
    audit(ctx, actor, "pin.clear", ctx.serverId);
  });
}

// 開ける（違えた数を 0 に・閉じていれば開ける）。audit は pin.unlock（前の数と、閉じていたか）
export function unlockPin(ctx: Ctx, actor: Actor): void {
  ctx.tx(() => {
    const r = row(ctx);
    ctx.db.prepare("UPDATE servers SET pin_fails = 0, pin_locked_at = NULL WHERE id = ?").run(ctx.serverId);
    audit(ctx, actor, "pin.unlock", ctx.serverId, { fails: r.pin_fails, locked: r.pin_locked_at !== null });
  });
}

// 照合（A18 の via=discord・危険の印の allow。gate のトランザクションの中で呼ぶ）。通れば null、断るなら理由。
// 違えた数・閉じたは、断った時もトランザクションに残る（gate は断る物を投げずに返す）
export function checkPin(ctx: Ctx, approvalId: string, pin: string | undefined, actor: Actor): PinRefusal | null {
  const r = row(ctx);
  const approval = ctx.db.prepare("SELECT id, session_id, turn_id, pin_fails FROM approvals WHERE id = ? AND server_id = ?").get(approvalId, ctx.serverId) as
    { id: string; session_id: string; turn_id: string; pin_fails: number };
  const now = ctx.clock.now();
  const refuse = (code: string, message: string, detail: Record<string, unknown> = {}): PinRefusal => {
    const quiet = QUIET.has(code) && ctx.db.prepare(
      `SELECT 1 FROM audit WHERE server_id = ? AND target = ? AND action = 'approval.refuse_pin' AND json_extract(detail, '$.reason') = ? AND at > ? LIMIT 1`,
    ).get(ctx.serverId, approval.id, code, now - AUDIT_QUIET_MS);
    if (!quiet) audit(ctx, actor, "approval.refuse_pin", approval.id, { reason: code, ...detail });
    return { code, message };
  };
  const notify = (body: string): void => {
    createNotice(ctx, { kind: "pin", dedupeKey: `pin:${newId("n", now)}`, body, sessionId: approval.session_id, turnId: approval.turn_id });
  };
  if (r.pin_hash === null || r.pin_salt === null || r.pin_params === null) {
    return refuse("pin_unset", "PIN が未設定なので、Discord から危険の印は許せない（CLI で san pin set。許すなら CLI で san approve <id> --danger）");
  }
  if (r.pin_locked_at !== null) {
    return refuse("pin_locked", `PIN を続けて ${PIN_FAILS_MAX} 回違えたので、Discord からの危険の許しは閉じてある（CLI の san pin unlock で開ける）`);
  }
  if (approval.pin_fails >= PIN_CARD_FAILS_MAX) {
    return refuse("pin_card_closed", `このカードで PIN を ${PIN_CARD_FAILS_MAX} 回違えたので、Discord からは許せない（CLI で san approve <id> --danger）`);
  }
  if (pin === undefined) return refuse("pin_required", "危険の印の付いた承認を Discord から許すには PIN が要る");
  const params = JSON.parse(r.pin_params) as Params;
  const want = Buffer.from(r.pin_hash, "hex");
  // 形の違う PIN も同じだけ時間を掛けて比べる（長さと形で答えを変えない）
  const got = derive(pinProblem(pin) === null ? pin : "", Buffer.from(r.pin_salt, "hex"), params);
  if (got.length === want.length && timingSafeEqual(got, want) && pinProblem(pin) === null) {
    if (r.pin_fails !== 0) ctx.db.prepare("UPDATE servers SET pin_fails = 0 WHERE id = ?").run(ctx.serverId);
    // 前回の成功から違えた数（閉じた・開けたをまたいで数える）
    const since = (ctx.db.prepare(
      `SELECT COUNT(*) AS n FROM audit WHERE server_id = ? AND action = 'approval.refuse_pin' AND json_extract(detail, '$.reason') IN ('pin_wrong', 'pin_wrong_locked')
         AND seq > COALESCE((SELECT MAX(seq) FROM audit WHERE server_id = ? AND action = 'pin.ok'), 0)`,
    ).get(ctx.serverId, ctx.serverId) as { n: number }).n;
    audit(ctx, actor, "pin.ok", approval.id);
    if (since > 0) notify(`PIN で危険の印を許した（前回の成功から ${since} 回違えた）`);
    return null;
  }
  const fails = r.pin_fails + 1;
  const cardFails = approval.pin_fails + 1;
  const locked = fails >= PIN_FAILS_MAX;
  ctx.db.prepare("UPDATE servers SET pin_fails = ?, pin_locked_at = ? WHERE id = ?").run(fails, locked ? ctx.clock.now() : null, ctx.serverId);
  ctx.db.prepare("UPDATE approvals SET pin_fails = ? WHERE id = ?").run(cardFails, approval.id);
  if (locked) {
    audit(ctx, actor, "pin.lock", ctx.serverId, { fails });
    notify(PIN_LOCKED_NOTICE);
    return refuse("pin_wrong_locked", `PIN が違う。続けて ${PIN_FAILS_MAX} 回違えたので、Discord からの危険の許しを閉じた（CLI の san pin unlock で開ける）`, { fails, card_fails: cardFails });
  }
  const cardLeft = PIN_CARD_FAILS_MAX - cardFails;
  notify(`PIN を違えた（残り ${PIN_FAILS_MAX - fails} 回で閉じる・このカードは残り ${cardLeft} 回）`);
  return refuse("pin_wrong", `PIN が違う（このカードで残り ${cardLeft} 回・続けて違えて閉じるまで残り ${PIN_FAILS_MAX - fails} 回）`, { fails, card_fails: cardFails });
}
