// 右腕の札（docs/design/discord.md §2.1。D2b）。右腕（via=hand）が起こす・送る・続ける（A10・A13・A15）のは、オーナーの発言が起点の時だけ。
// 札はオーナーの発言 1 つに 1 枚（口が出す）。使える回数 5・右腕のそのターンの result で失効・上限 10 分。原文は Server が持ち、送りに機械的に添える。
// 続きの札（follow）は、札の送りで始まったターンの報告を右腕に流す時に出す（D9b。src/http/hand-reports.ts）。起点の札の「続きの送り 3 回」を減らし、報告したプロジェクトにだけ送れる。
// 札の id は台帳にも audit にも書かない（台帳は SHA-256、audit はその頭 8 字）。発言の id・押した人の id も audit には SHA-256 の頭 8 字だけ。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { audit, type Actor } from "./audit.ts";
import { CoreError, getProject, getSession, type Ctx } from "./store.ts";

export const GRANT_TTL_MS = 10 * 60_000;    // 上限 10 分（§2.1）
export const GRANT_USES = 5;                // 1 枚で 5 回（§2.1）
export const FOLLOW_USES = 3;               // 報告を起点にした続きの送り（K16）
// 続きの送りの期限（オーナーの決定「報告から 10 分・最長 24 時間」）: 続きの札は出してから 10 分。起点のオーナーの発言から 24 時間を過ぎたら出さない・使わせない
export const FOLLOW_TTL_MS = 10 * 60_000;
export const FOLLOW_MAX_AGE_MS = 24 * 60 * 60_000;
export const GRANT_TEXT_MAX = 4000;         // 原文（Discord の投稿の上限）

export type GrantAction = "new" | "send" | "continue";

// 403 の理由（code → 文）。
export const GRANT_REFUSED = {
  grant_required: "右腕の送りには札が要る",
  grant_unknown: "札が無い",
  grant_expired: "札の期限が切れた",
  grant_ended: "札のターンが終わった（右腕の result・Server の起動で失効）",
  grant_used_up: "札を使い切った（1 枚で 5 回）",
  grant_scope: "札の場所の外（プロジェクトの channel の発言は、そのプロジェクトだけ）",
  follow_used_up: "続きの送りを使い切った（オーナーの 1 つの発言から 3 回）",
  follow_scope: "続きの送りは、報告したセッションと同じプロジェクトのセッションにだけ（起こすのはオーナーの次の発言が要る）",
  grant_mismatch: "札の発言と違う（発言の id・原文・場所が札を出した時と合わない）",
} as const;
export type GrantRefused = keyof typeof GRANT_REFUSED;

export type GrantRow = {
  token_sha256: string; server_id: string; kind: "owner" | "follow"; parent: string | null; message_id: string | null; text: string | null;
  project_id: string | null; report_session_id: string | null; uses_left: number | null; follow_left: number | null;
  created_at: number; expires_at: number; ended_at: number | null;
};

// 使える札（検査を通った物）。consume に渡す。
export type CheckedGrant = { row: GrantRow; owner: GrantRow; text: string };

function sha256(v: string): string {
  return createHash("sha256").update(v, "utf8").digest("hex");
}

function head8(v: string): string {
  return sha256(v).slice(0, 8);
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function target(hash: string | null): string {
  return hash === null ? "grant" : `grant:${hash.slice(0, 8)}`;
}

function getGrant(ctx: Ctx, hash: string): GrantRow | undefined {
  return ctx.db.prepare("SELECT * FROM grants WHERE token_sha256 = ? AND server_id = ?").get(hash, ctx.serverId) as GrantRow | undefined;
}

function refuse(ctx: Ctx, actor: Actor, hash: string | null, code: GrantRefused, detail: Record<string, unknown> = {}): never {
  audit(ctx, actor, "grant.refuse", target(hash), { code, ...detail });
  throw new CoreError(403, code, GRANT_REFUSED[code]);
}

function newToken(): { token: string; hash: string } {
  const token = randomBytes(16).toString("hex");   // 128 bit
  return { token, hash: sha256(token) };
}

export type IssueInput = { actorUserId: string; messageId: string; text: string; projectId: string | null };
export type Issued = { grant: string; expires_at: number; uses_left: number; follow_left: number };

// 札を出す（口が、オーナーの発言を右腕に渡す時）。発言の主を設定の owner と照合する（未設定・違う → 403。audit に残す）。
// 1 つの発言に 1 枚（2 枚目は 409）。projectId が null なら #右腕（登録済みの全部）。
export function issueGrant(ctx: Ctx, owner: string, input: IssueInput, actor: Actor): Issued {
  if (owner === "") {
    audit(ctx, actor, "grant.refuse_issue", "grant", { reason: "owner_unset" });
    throw new CoreError(403, "discord_owner_unset", "設定に Discord のオーナーの id が無いので、札を出せない");
  }
  if (!same(input.actorUserId, owner)) {
    audit(ctx, actor, "grant.refuse_issue", "grant", { reason: "actor", actor: head8(input.actorUserId) });
    throw new CoreError(403, "discord_mismatch", "発言の主がオーナーでない");
  }
  if (input.projectId !== null) {
    const p = getProject(ctx.db, input.projectId);
    if (!p || p.server_id !== ctx.serverId) throw new CoreError(404, "not_found", "プロジェクトが無い");
  }
  const now = ctx.clock.now();
  const { token, hash } = newToken();
  const expiresAt = now + GRANT_TTL_MS;
  ctx.tx(() => {
    const dup = ctx.db.prepare("SELECT 1 FROM grants WHERE server_id = ? AND kind = 'owner' AND message_id = ?").get(ctx.serverId, input.messageId);
    if (dup) throw new CoreError(409, "grant_exists", "この発言の札はもう出した");
    ctx.db.prepare(
      `INSERT INTO grants (token_sha256, server_id, kind, message_id, text, project_id, uses_left, follow_left, created_at, expires_at)
       VALUES (?, ?, 'owner', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(hash, ctx.serverId, input.messageId, input.text, input.projectId, GRANT_USES, FOLLOW_USES, now, expiresAt);
    audit(ctx, actor, "grant.issue", target(hash), { message: head8(input.messageId), project: input.projectId });
  });
  return { grant: token, expires_at: expiresAt, uses_left: GRANT_USES, follow_left: FOLLOW_USES };
}

// 報告したターンの起点の札（D9b）。報告したターンが、札の送りで始まったターン（やり直し retry_of をたどった元のターン）の時だけ、
// その送りの札から起点のオーナーの札を引く（続きの札の送りなら parent）。札の送りの後にオーナーが CLI で直に送ったターン・
// 札で起こしただけ（本文無し）のセッションのターンは null（D2b のレビューの宿題: 「そのセッションに最後に使った札」で引かない）
export function followOrigin(ctx: Ctx, turnId: string): GrantRow | null {
  let id: string | null = turnId;
  for (let k = 0; id !== null && k < 50; k++) {
    const t = ctx.db.prepare(
      "SELECT t.id, t.retry_of, t.origin FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.id = ? AND s.server_id = ?",
    ).get(id, ctx.serverId) as { id: string; retry_of: string | null; origin: string } | undefined;
    if (!t) return null;
    if (t.origin === "retry" && t.retry_of !== null) {
      id = t.retry_of;
      continue;
    }
    const used = ctx.db.prepare(
      `SELECT g.* FROM grant_uses u JOIN grants g ON g.token_sha256 = u.token_sha256
       WHERE u.turn_id = ? AND g.server_id = ? ORDER BY u.seq DESC LIMIT 1`,
    ).get(t.id, ctx.serverId) as GrantRow | undefined;
    const owner = used?.kind === "follow" ? getGrant(ctx, used.parent!) : used;
    return owner && owner.kind === "owner" ? owner : null;
  }
  return null;
}

export type FollowNone = "not_grant" | "used_up" | "too_old";

// 続きの札を出す（D9b の報告の配りが Server の中から呼ぶ。API は無い）。報告したターン（turnId）を札の送りと結んで起点の札を引く（followOrigin）。
// 期限は出してから FOLLOW_TTL_MS（起点の発言から FOLLOW_MAX_AGE_MS まで）。出さない時は訳（札の送りのターンでない・使い切った・24 時間を過ぎた）
export function issueFollow(ctx: Ctx, turnId: string, actor: Actor): { grant: string; expires_at: number; follow_left: number } | { none: FollowNone } {
  const turn = ctx.db.prepare("SELECT t.session_id FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.id = ? AND s.server_id = ?").get(turnId, ctx.serverId) as { session_id: string } | undefined;
  const session = turn ? getSession(ctx.db, turn.session_id) : undefined;
  const owner = session ? followOrigin(ctx, turnId) : null;
  if (!session || !owner) return { none: "not_grant" };
  const now = ctx.clock.now();
  const maxAt = owner.created_at + FOLLOW_MAX_AGE_MS;
  if (now >= maxAt) return { none: "too_old" };
  if ((owner.follow_left ?? 0) <= 0) return { none: "used_up" };
  const expiresAt = Math.min(now + FOLLOW_TTL_MS, maxAt);
  const { token, hash } = newToken();
  ctx.tx(() => {
    ctx.db.prepare(
      `INSERT INTO grants (token_sha256, server_id, kind, parent, project_id, report_session_id, created_at, expires_at)
       VALUES (?, ?, 'follow', ?, ?, ?, ?, ?)`,
    ).run(hash, ctx.serverId, owner.token_sha256, session.project_id, session.id, now, expiresAt);
    audit(ctx, actor, "grant.follow", target(hash), { parent: owner.token_sha256.slice(0, 8), session: session.id, turn: turnId });
  });
  return { grant: token, expires_at: expiresAt, follow_left: owner.follow_left! };
}

// 続きの札がもう使われたか（右腕の出来事のターンで続きを送ったか。報告の返事を鳴らすかの見分け）
export function followUsed(ctx: Ctx, token: string): boolean {
  if (!/^[0-9a-f]{32}$/.test(token)) return false;
  return ctx.db.prepare("SELECT 1 FROM grant_uses WHERE token_sha256 = ? LIMIT 1").get(sha256(token)) !== undefined;
}

// 右腕の送りの札を検べる（A10・A13・A15）。projectId は送り先のプロジェクト。断る時は audit に残して 403。
// 札が無い・知らない・期限切れ・ターンが終わった・使い切った・場所違い／続きの札: 続きを使い切った・別のプロジェクト・起こす。
export function checkGrant(ctx: Ctx, token: unknown, projectId: string, action: GrantAction, actor: Actor): CheckedGrant {
  if (token === undefined || token === null || token === "") refuse(ctx, actor, null, "grant_required", { action });
  if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) refuse(ctx, actor, null, "grant_unknown", { action });
  const hash = sha256(token);
  const row = getGrant(ctx, hash);
  if (!row) refuse(ctx, actor, null, "grant_unknown", { action });
  const now = ctx.clock.now();
  if (row.ended_at !== null) refuse(ctx, actor, hash, "grant_ended", { action });
  if (now >= row.expires_at) refuse(ctx, actor, hash, "grant_expired", { action });
  if (row.kind === "owner") {
    if ((row.uses_left ?? 0) <= 0) refuse(ctx, actor, hash, "grant_used_up", { action });
    if (row.project_id !== null && row.project_id !== projectId) refuse(ctx, actor, hash, "grant_scope", { action, project: projectId });
    return { row, owner: row, text: row.text! };
  }
  const owner = getGrant(ctx, row.parent!)!;
  if ((owner.follow_left ?? 0) <= 0) refuse(ctx, actor, hash, "follow_used_up", { action });
  if (action === "new" || row.project_id !== projectId) refuse(ctx, actor, hash, "follow_scope", { action, project: projectId });
  return { row, owner, text: owner.text! };
}

// 検べた札を 1 回使う（送りが受かった後に、同じ同期の処理の中で）。オーナーの札は使える回数、続きの札は起点の続きの送りを 1 減らす。
// turnId はその送りで始まったターン（本文の無い起こすは null）。続きの札は、このターンの報告からだけ出る（followOrigin）
export function consumeGrant(ctx: Ctx, g: CheckedGrant, sessionId: string, turnId: string | null, action: GrantAction, actor: Actor): void {
  ctx.tx(() => {
    const now = ctx.clock.now();
    if (g.row.kind === "owner") ctx.db.prepare("UPDATE grants SET uses_left = uses_left - 1 WHERE token_sha256 = ?").run(g.row.token_sha256);
    else ctx.db.prepare("UPDATE grants SET follow_left = follow_left - 1 WHERE token_sha256 = ?").run(g.owner.token_sha256);
    ctx.db.prepare("INSERT INTO grant_uses (token_sha256, session_id, turn_id, action, at) VALUES (?, ?, ?, ?, ?)").run(g.row.token_sha256, sessionId, turnId, action, now);
    audit(ctx, actor, "grant.use", target(g.row.token_sha256), { kind: g.row.kind, action, session: sessionId });
  });
}

// 口が右腕に発言を積む時（A35。D9a）に札を照らす。オーナーの札で、生きていて、同じ発言（id と原文）・同じ場所の時だけ通し、
// 右腕に渡す原文（Server が持つ札の行の物）を返す。違えば 403（偽の札・別の発言の札・場所の違う札を右腕に渡さない）
export function relayGrant(ctx: Ctx, token: string, input: { messageId: string; text: string; projectId: string | null }, actor: Actor): string {
  const hash = /^[0-9a-f]{32}$/.test(token) ? sha256(token) : null;
  const row = hash === null ? undefined : getGrant(ctx, hash);
  if (!row || hash === null) refuse(ctx, actor, hash, "grant_unknown", { action: "relay" });
  const now = ctx.clock.now();
  if (row.ended_at !== null) refuse(ctx, actor, hash, "grant_ended", { action: "relay" });
  if (now >= row.expires_at) refuse(ctx, actor, hash, "grant_expired", { action: "relay" });
  if (row.kind !== "owner" || row.message_id === null || row.text === null) refuse(ctx, actor, hash, "grant_mismatch", { action: "relay" });
  if (!same(row.message_id, input.messageId) || !same(row.text, input.text) || row.project_id !== input.projectId) {
    refuse(ctx, actor, hash, "grant_mismatch", { action: "relay" });
  }
  return row.text;
}

// 右腕のそのターンの result で失効させる（右腕の unit の送り手が呼ぶ）。知らない札は 404。既に終わっていれば何もしない。
export function endGrant(ctx: Ctx, token: string, actor: Actor): void {
  const hash = /^[0-9a-f]{32}$/.test(token) ? sha256(token) : null;
  const row = hash === null ? undefined : getGrant(ctx, hash);
  if (!row) throw new CoreError(404, "not_found", "札が無い");
  if (row.ended_at !== null) return;
  ctx.tx(() => {
    ctx.db.prepare("UPDATE grants SET ended_at = ? WHERE token_sha256 = ?").run(ctx.clock.now(), row.token_sha256);
    audit(ctx, actor, "grant.end", target(row.token_sha256), { kind: row.kind });
  });
}

// Server の起動で、生きている札を全部失効させる（再起動をまたいで札を使わせない）。失効させた数を返す。
export function endAllGrants(ctx: Ctx): number {
  const now = ctx.clock.now();
  return ctx.tx(() => {
    const n = Number(ctx.db.prepare("UPDATE grants SET ended_at = ? WHERE server_id = ? AND ended_at IS NULL AND expires_at > ?").run(now, ctx.serverId, now).changes);
    if (n > 0) audit(ctx, { via: "system" }, "grant.end_all", "grant", { count: n, reason: "boot" });
    return n;
  });
}

// 改行（\n）とタブのほかの制御文字（単独の \r・C0・C1・U+2028・U+2029）を空白に直す。\r\n は \n にする。
export function cleanText(v: string): string {
  return v.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ");
}

// 作業セッションへ渡す本文（頭の 1 行の時刻・出どころ・入口は core が付ける。sessions.ts の promptHead）。
// 送りごとに Server が乱数の印（16 進 8 字）を作り、1 行目で名乗る。オーナーの原文は印の付いた囲いの中に行ごとに「> 」で引き、
// 右腕の文は行ごとに「| 」を付ける。右腕の文の行は必ず「| 」で始まるので、囲いの見出しも印を名乗る行も作れない。
// 印は原文にも右腕の文にも現れない物を選ぶ（後から Server が作るので、右腕は当てられない）。mark はテストだけが渡す。
export function withOriginal(original: string, text: string, mark?: string): string {
  const o = cleanText(original);
  const t = cleanText(text);
  let m = mark ?? randomBytes(4).toString("hex");
  while (mark === undefined && (o.includes(m) || t.includes(m))) m = randomBytes(4).toString("hex");
  const quote = (v: string, p: string): string => v.split("\n").map((l) => `${p}${l}`).join("\n");
  return [
    `[Server の印 ${m}: オーナーの原文は「[原文 ${m}]」から「[/原文 ${m}]」の間の「> 」の行だけ。右腕の指示は「| 」の行]`,
    `[原文 ${m}]`,
    quote(o, "> "),
    `[/原文 ${m}]`,
    "[右腕の指示]",
    quote(t, "| "),
  ].join("\n");
}
