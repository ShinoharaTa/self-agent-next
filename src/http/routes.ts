// API の一覧（docs/design/m1-core.md §4.2 の A1〜A38）。段・要求・応答は表のとおり。誤りは {error:{code,message}}。
// 状態を書くのは core（sessions）と approvals。ここは本文の検査と、台帳を応答の形に直すだけ
// （プロジェクトの名前・許可の組の変更（A8）は core に口が無いので、ここで 1 つのトランザクションで書く）。
// 入口ごとの可否（docs/design/discord.md §2・§3.4・§6。D2a）は server.ts が Route の hand・door・marked で決める。
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { checkPolicy } from "../approvals/policy.ts";
import type { ApprovalGate, ApprovalRow } from "../approvals/gate.ts";
import { getApproval, inputSha256, type DiscordProof } from "../approvals/gate.ts";
import type { RuleEnv } from "../approvals/rules.ts";
import type { Config } from "../config.ts";
import { audit, type Actor } from "../core/audit.ts";
import { claimReport, dailyCounts, dailyLines, dueDay, ensureReport, latestReport, storedReport, windowOf, type DailyReport } from "../core/daily.ts";
import { discordEnabled, setDiscordEnabled } from "../core/discord-flag.ts";
import { checkPin, clearPin, PIN_MAX, pinState, pinStatus, setPin, unlockPin } from "../core/pin.ts";
import { checkGrant, cleanText, consumeGrant, endGrant, followOrigin, followUsed, GRANT_TEXT_MAX, issueGrant, relayGrant, withOriginal } from "../core/grants.ts";
import { checkHandLimit, handUse } from "../core/hand-limits.ts";
import { parseDigest, type Digest } from "../core/digest.ts";
import { ringOf } from "../core/ring.ts";
import { ackNotice, type NoticeRow } from "../core/notices.ts";
import { addProject, type Display, type Places, type Sessions } from "../core/sessions.ts";
import { CoreError, getProject, getSession, getTurn, lastTurn, type Ctx, type LineRow, type ProjectRow, type TurnRow } from "../core/store.ts";
import type { SigninStatus } from "../notify/signin.ts";
import type { Doors } from "../os/doors.ts";
import type { PeerOrigin } from "../os/peer.ts";
import type { Bus, Policy } from "../ports.ts";
import type { Effort } from "../runtime/types.ts";
import { deviceCookie, type Device, type Devices, type Pairing } from "./auth.ts";
import { HAND_WAIT_MAX_MS, UNAVAILABLE, type HandRelay, type Unavailable } from "./hand-relay.ts";
import { handApproval, handLines, handNotice, handSession, handTitle, handTurn, secretTurns } from "./hand-view.ts";
import type { EventHub, HubViews } from "./sse.ts";
import { CSP, readStatic } from "./static.ts";

export type Level = 0 | 1 | 2;
// 入口: web = TCP、cli = ソケットの普通のシェル、discord = Discord の口の unit、hand = 右腕の unit（src/os/peer.ts で見分ける）
export type Via = "web" | "cli" | "discord" | "hand";

// 要求（server.ts が段・印・本文を読み終えた後の形）。
export type Req = {
  raw: IncomingMessage;
  res: ServerResponse;
  via: Via;
  level: Level;
  device: Device | null;
  turn: string | undefined;    // 印のヘッダ（在れば空文字でも文字列）
  origin: PeerOrigin | undefined;   // ソケットの相手の見分け（marked の API でだけ調べる。TCP・調べない OS では undefined）
  query: URLSearchParams;
  body: Record<string, unknown>;
  headers: Record<string, string>;   // 応答に必ず付ける物（X-Server-Now など）
};

// null = ハンドラが自分で応答を書いた（SSE）。
export type Reply = { status: number; body?: unknown; raw?: { data: Buffer; type: string }; headers?: Record<string, string> } | null;

export type Route = {
  id: string;                       // A1〜A38
  method: string;
  path: RegExp;
  level: Level;
  only?: "tcp" | "socket";
  marked?: true | "gate";           // 印の在る・基盤の子からの要求を断る（承認系・設定系。§5.5 の 5）。"gate" は調べて gate に渡す（A18）
                                    // true の物は via=discord からも断る（設定系は CLI だけ）
  hand?: "free" | "grant" | "only"; // 右腕（via=hand）に許す物（右腕の道具。discord.md §2）。無い物は 403 hand_forbidden。
                                    // "grant" は札が要る（D2b。ハンドラが本文の grant を検べる）。"only" は右腕だけ（札の失効）。在る物は要求元が分からない時も 403
  door?: true;                      // Discord の口（via=discord）だけが使う（カードの登録・設定の読み出し）
  unknownOk?: true;                 // 要求元が分からない（unknown）時も受ける（A1・A3・A28。中身はハンドラが絞る）
  handle(req: Req, params: string[]): Reply | Promise<Reply>;
};

export type AppDeps = {
  ctx: Ctx;
  bus: Pick<Bus, "on">;            // core と同じ物（SSE が聞く）
  core: Sessions;
  gate: Pick<ApprovalGate, "decide" | "registerCard">;
  config: Config;
  bootId: string;
  bootAt: number;
  version: string;
  signin: () => SigninStatus[];
  places: Places;                  // プロジェクトの登録で断る場所
  ruleEnv: RuleEnv;                // 許可の組の検査
  webDir: string;
  doors: Doors;                    // 口の unit を止める（san discord off）
};

export type RouteDeps = AppDeps & { devices: Devices; pairing: Pairing; hub: EventHub; relay: HandRelay; port: () => number; peerCheck: () => "ok" | "broken" | "skipped" };

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const DISPLAYS: Display[] = ["your_turn", "running", "quota_wait", "failed", "idle", "offline"];
const WAITING = ["approval", "question", "failed", "interrupted"];
const LINES_DEFAULT = 100;
const LINES_MAX = 500;
const LABEL_MAX = 64;
const NAME_MAX = 100;        // プロジェクトの名前・セッションの題
const PATH_MAX = 4096;
const MODEL_MAX = 100;
const MESSAGE_MAX = 2000;    // 拒否の理由
const CODE_MAX = 64;         // 合言葉（本物は 22 字）
const CONTROL = /[\u0000-\u001f\u007f]/;   // NUL・改行を含む制御文字
const DISCORD_ID = /^[0-9]{1,20}$/;          // Discord の id（snowflake）
const SHA256_HEX = /^[0-9a-f]{64}$/;
const GRANT_HEX = /^[0-9a-f]{32}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SAN_TEXT_MAX = 6000;   // /san new・send の文（Discord の command の文字列の欄の上限。CLI には上限が無いので Discord の上限に合わせる。D11）
const PROOF_KEYS = ["actor_user_id", "interaction_id"];   // /san の直の道（A10・A13・A14 の via=discord。D11）
const ENDED_TURN = ["done", "failed", "stopped", "interrupted", "quota_wait", "retried"];
export const HAND_TITLE_HEAD = "右腕: ";
// 右腕の 1 行の知らせ（A39。D9b）。右腕は鍵だけを送り、文は Server が持つ
export const HAND_NOTES = {
  resume_failed: "右腕: 前の会話を引き継げなかったので、新しい会話で始めた（前の話は覚えていない）",
} as const;
export type HandNote = keyof typeof HAND_NOTES;
export const HAND_NOTES_PER_HOUR = 3;   // 右腕が起こしたセッションの題の頭（D9a。題に Server の印らしい文を作らせない）

// ---- 本文の検査 ----

function bad(message: string): never {
  throw new CoreError(422, "invalid_body", message);
}

function keys(body: Record<string, unknown>, known: string[]): void {
  for (const k of Object.keys(body)) if (!known.includes(k)) bad(`知らない鍵 ${k}`);
}

function reqStr(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== "string" || v.trim() === "") bad(`${key} は空でない文字列`);
  return v;
}

function optStr(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") bad(`${key} は文字列`);
  return v;
}

function optNullStr(body: Record<string, unknown>, key: string): string | null | undefined {
  const v = body[key];
  if (v === undefined || v === null) return v;
  if (typeof v !== "string") bad(`${key} は文字列か null`);
  return v;
}

// 1 行の短い文字列（名前・題・ラベル・モデル）。前後の空白を落とし、空・長すぎ・制御文字は 422。
function line(v: string, key: string, max: number): string {
  const t = v.trim();
  if (t === "" || t.length > max) bad(`${key} は 1〜${max} 字`);
  if (CONTROL.test(t)) bad(`${key} に制御文字を入れられない`);
  return t;
}

function intParam(q: URLSearchParams, key: string): number | undefined {
  const v = q.get(key);
  if (v === null || v === "") return undefined;
  if (!/^\d{1,15}$/.test(v)) throw new CoreError(422, "invalid_query", `${key} は 0 以上の整数`);
  return Number(v);
}

function json(v: string | null): unknown {
  if (v === null) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

function actorOf(req: Req): Actor {
  return { via: req.via, deviceId: req.device?.id ?? null };
}

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const noContent: Reply = { status: 204 };

// ---- 応答の形 ----

export function projectView(p: ProjectRow): { id: string; name: string; path: string; runtime: string; policy: unknown } {
  return { id: p.id, name: p.name, path: p.path, runtime: p.runtime, policy: json(p.policy) ?? {} };
}

// origin・via は頼んだ人（discord.md §1.3 の開始の行。D6 で足した）
export function turnView(t: TurnRow): { id: string; status: string; attempt: number; retry_due_at: number | null; error_kind: string | null; usage: unknown; digest: Digest | null; origin: string; via: string } {
  return { id: t.id, status: t.status, attempt: t.attempt, retry_due_at: t.retry_due_at, error_kind: t.error_kind, usage: json(t.usage), digest: parseDigest(t.digest), origin: t.origin, via: t.via };
}

// kinds は当たった型の全部（質問と古い行は null。D4 の 003-digest）・turn_id は承認のターン（どちらも D7 で足した。口の厳しさの見分けとカードの理由）
export function approvalView(a: ApprovalRow): Record<string, unknown> {
  const input = (json(a.input) ?? {}) as Record<string, unknown>;
  const kinds = json((a as ApprovalRow & { kinds?: string | null }).kinds ?? null);
  return {
    id: a.id, kind: a.kind, session_id: a.session_id, turn_id: a.turn_id, tool: a.tool, summary: a.summary, input,
    ...(a.kind === "question" ? { questions: input.questions ?? [] } : {}),
    rule: a.rule, kinds: Array.isArray(kinds) ? kinds : null,
    danger: a.danger === 1, status: a.status, expires_at: a.expires_at, decided_at: a.decided_at, via: a.via,
    input_sha256: inputSha256(a),   // 口はこれをカードに持たせて A18 に返すだけ（自分で正規化しない。discord.md §3.4）
  };
}

function lineView(l: Omit<LineRow, "session_id">): { seq: number; turn_id: string | null; kind: string; body: unknown; created_at: number } {
  return { seq: l.seq, turn_id: l.turn_id, kind: l.kind, body: json(l.body), created_at: l.created_at };
}

function noticeView(ctx: Ctx, n: NoticeRow): Record<string, unknown> {
  let session: Record<string, unknown> | null = null;
  if (n.session_id) {
    const s = ctx.db.prepare(
      `SELECT s.id, s.title, s.runtime, p.id AS project_id, p.name AS project_name, v.id AS server_id, v.name AS server_name
       FROM sessions s JOIN projects p ON p.id = s.project_id JOIN servers v ON v.id = s.server_id WHERE s.id = ?`,
    ).get(n.session_id) as { id: string; title: string; runtime: string; project_id: string; project_name: string; server_id: string; server_name: string } | undefined;
    if (s) session = { id: s.id, title: s.title, project: { id: s.project_id, name: s.project_name }, runtime: s.runtime, server: { id: s.server_id, name: s.server_name } };
  }
  const a = n.approval_id ? getApproval(ctx, n.approval_id) : undefined;
  // 終わり（done）は、札の送りで始まったターンなら右腕が報告する（hand_report: true）。口はそうでない物だけを #右腕 に 1 行（D11。重ねない）
  const handReport = n.kind === "done" ? { hand_report: n.turn_id === null ? false : followOrigin(ctx, n.turn_id) !== null } : {};
  return { id: n.id, kind: n.kind, session, ...(a ? { approval: approvalView(a) } : {}), ...handReport, body: n.body, due_at: n.due_at, created_at: n.created_at };
}

// SSE が出来事の id から引く形。
export function hubViews(ctx: Ctx, core: Sessions): HubViews {
  return {
    line(seq) {
      const l = ctx.db.prepare(
        "SELECT l.* FROM lines l JOIN sessions s ON s.id = l.session_id WHERE l.seq = ? AND s.server_id = ?",
      ).get(seq, ctx.serverId) as LineRow | undefined;
      return l ? { session_id: l.session_id, ...lineView(l) } : undefined;
    },
    session(id) {
      const s = getSession(ctx.db, id);
      return s && s.server_id === ctx.serverId ? core.view(id) : undefined;
    },
    approval(id) {
      const a = getApproval(ctx, id);
      return a ? approvalView(a) : undefined;
    },
    notice(id, handled) {
      const n = ctx.db.prepare("SELECT id, kind, session_id FROM notices WHERE id = ? AND server_id = ?").get(id, ctx.serverId) as
        { id: string; kind: string; session_id: string | null } | undefined;
      return n ? { id: n.id, kind: n.kind, session_id: n.session_id, handled } : undefined;
    },
    quota(runtime, account, window) {
      return ctx.db.prepare(
        "SELECT runtime, account, window, status, resets_at, seen_at FROM quotas WHERE server_id = ? AND runtime = ? AND account = ? AND window = ?",
      ).get(ctx.serverId, runtime, account, window) as object | undefined;
    },
  };
}

// ---- 一覧 ----

export function buildRoutes(d: RouteDeps): Route[] {
  const { ctx, core } = d;
  const db = ctx.db;

  const session = (id: string) => {
    const s = getSession(db, id);
    if (!s || s.server_id !== ctx.serverId) throw new CoreError(404, "not_found", "セッションが無い");
    return s;
  };
  const project = (id: string): ProjectRow => {
    const p = getProject(db, id);
    if (!p || p.server_id !== ctx.serverId) throw new CoreError(404, "not_found", "プロジェクトが無い");
    return p;
  };
  const approval = (id: string): ApprovalRow => {
    const a = getApproval(ctx, id);
    if (!a) throw new CoreError(404, "not_found", "承認が無い");
    return a;
  };
  const handNoticeView = (n: NoticeRow): Record<string, unknown> => {
    const s = n.session_id ? getSession(db, n.session_id) : undefined;
    const p = s ? getProject(db, s.project_id) : undefined;
    return handNotice(ctx, n, s && p ? { id: s.id, title: s.title, project: { id: p.id, name: p.name } } : null, n.approval_id ? getApproval(ctx, n.approval_id) : undefined);
  };
  // 長く待つ GET の待ち（?wait=ms。既定と上限は HAND_WAIT_MAX_MS）と、繋がりが切れた合図
  const waitOf = (req: Req): number => Math.min(intParam(req.query, "wait") ?? HAND_WAIT_MAX_MS, HAND_WAIT_MAX_MS);
  const closedOf = (req: Req): Promise<void> => new Promise((resolve) => {
    if (req.raw.socket.destroyed) return resolve();
    req.res.once("close", () => resolve());
  });
  // 発言の頭の場所の 1 行（discord.md §2「頭に [場所=project:<名前> session:<id>] を Server が付ける」）。名前の [ ] と改行は替える
  const notesAt: number[] = [];   // A39 を受けた時刻（連打の上限）
  const placeName = (name: string): string => cleanText(name).replace(/[\r\n]+/g, " ").replace(/\[/g, "［").replace(/\]/g, "］").slice(0, NAME_MAX);
  // /san の直の道（D11。docs/design/discord.md §2「右腕を通さない道」・§3.4 と同じ考え）: via=discord の A10・A13・A14 は、押した人の id
  // （actor_user_id = 設定の owner）と interaction の id が要る。1 つの interaction で 2 回は動かさない（discord_commands に SHA-256 だけ）。
  // 違えば 403 discord_mismatch・使った id は 409 interaction_used（audit に残す。id はハッシュの頭だけ）
  const head8 = (v: string): string => createHash("sha256").update(v).digest("hex").slice(0, 8);
  // 照らした後、動かしたセッションの id を note で audit に残す（new はセッションを作った後）。via=discord の文は SAN_TEXT_MAX 字まで（422）
  const discordCommand = (req: Req, action: "new" | "send" | "stop"): ((sessionId: string) => void) => {
    if (req.via !== "discord") return () => undefined;
    const actor = req.body.actor_user_id;
    const iid = req.body.interaction_id;
    const owner = d.config.discord.owner_user_id;
    const idOk = (v: unknown): v is string => typeof v === "string" && DISCORD_ID.test(v);
    if (owner === "" || !idOk(actor) || !idOk(iid) || actor !== owner) {
      audit(ctx, actorOf(req), "discord.command_refuse", action, { actor: typeof actor === "string" ? head8(actor) : null, interaction: typeof iid === "string" ? head8(iid) : null });
      throw new CoreError(403, "discord_mismatch", "押した人がオーナーでないか、interaction の id が無い");
    }
    const text = req.body.text;
    if (action !== "stop" && typeof text === "string" && text.length > SAN_TEXT_MAX) bad(`text は ${SAN_TEXT_MAX} 字まで`);
    const h = createHash("sha256").update(iid).digest("hex");
    const r = db.prepare("INSERT INTO discord_commands (interaction_sha256, server_id, action, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(h, ctx.serverId, action, ctx.clock.now());
    if (r.changes === 0) {
      audit(ctx, actorOf(req), "discord.command_refuse", action, { reason: "used", interaction: h.slice(0, 8) });
      throw new CoreError(409, "interaction_used", "この interaction はもう使った");
    }
    return (sessionId) => audit(ctx, actorOf(req), "discord.command", action, { interaction: h.slice(0, 8), session_id: sessionId });
  };
  const reportView = (r: DailyReport, stored: boolean): Record<string, unknown> =>
    ({ date: r.date, from_at: r.from_at, to_at: r.to_at, counts: r.counts, lines: dailyLines(r, d.config.timezone), created_at: r.created_at, posted_at: r.posted_at, stored });

  return [
    { id: "A1", method: "GET", path: /^\/api\/health$/, level: 0, unknownOk: true, handle: () => ok({ ok: true }) },

    { id: "A2", method: "GET", path: /^\/api\/me$/, level: 1, handle: (req) => ok({ level: req.level, ...(req.device ? { device: req.device } : {}) }) },

    {
      id: "A3", method: "GET", path: /^\/api\/status$/, level: 1, unknownOk: true,
      handle: (req) => {
        // 要求元が分からない時は、秘密でない最小の物だけ（見分けの状態と旗）
        if (req.origin?.kind === "unknown") return ok({ peer_check: d.peerCheck(), discord: { enabled: discordEnabled(ctx) } });
        const server = db.prepare("SELECT id, name FROM servers WHERE id = ?").get(ctx.serverId) as { id: string; name: string };
        const quotas = db.prepare(
          "SELECT runtime, account, window, status, resets_at, seen_at FROM quotas WHERE server_id = ? ORDER BY runtime, account, window",
        ).all(ctx.serverId);
        const count = (sql: string): number => (db.prepare(sql).get(ctx.serverId) as { n: number }).n;
        return ok({
          server: { id: server.id, name: server.name, version: d.version, boot_at: d.bootAt },
          quotas,
          signin: d.signin(),
          peer_check: d.peerCheck(),   // 要求元の見分けの起動時の自己診断（#50。Linux 以外は skipped）
          // 値は出さない。pin（unset / set / locked。D8）はソケットの普通のシェル（via=cli）で、印（SAN_TURN）も基盤の子の scope も無い要求にだけ（D11）
          discord: { enabled: discordEnabled(ctx), owner_set: d.config.discord.owner_user_id !== "", ...(req.via === "cli" && req.turn === undefined && req.origin?.kind !== "turn" ? { pin: pinState(ctx) } : {}) },
          permission_mode: d.config.claude.permission_mode,   // 承認の形（auto / cards。docs/design/discord.md §3.5）
          hand: { alive: d.relay.alive(), reports_dropped: d.relay.dropped },   // 右腕が受け取りに来ているか・渡さずに捨てた報告の数（D9b。起動から）
          counts: {
            inbox: count("SELECT COUNT(*) AS n FROM notices WHERE server_id = ? AND handled_at IS NULL"),
            running: count("SELECT COUNT(*) AS n FROM sessions WHERE server_id = ? AND status IN ('running', 'waiting_approval')"),
            queued: count("SELECT COUNT(*) AS n FROM sessions WHERE server_id = ? AND status = 'queued'"),
            quota_wait: count("SELECT COUNT(*) AS n FROM sessions WHERE server_id = ? AND status = 'quota_wait'"),
          },
        });
      },
    },

    {
      id: "A4", method: "GET", path: /^\/api\/inbox$/, level: 1, hand: "free",
      handle: (req) => {
        // 各組は due_at の在る物を近い順 → 無い物を古い順
        const rows = db.prepare(
          `SELECT * FROM notices WHERE server_id = ? AND handled_at IS NULL
           ORDER BY (due_at IS NULL), due_at, created_at, rowid`,
        ).all(ctx.serverId) as NoticeRow[];
        const waiting: unknown[] = [];
        const info: unknown[] = [];
        // 右腕には出口を通した形だけ（承認の入力・要約を渡さない。hand-view.ts）
        const view = req.via === "hand" ? (n: NoticeRow) => handNoticeView(n) : (n: NoticeRow) => noticeView(ctx, n);
        for (const n of rows) (WAITING.includes(n.kind) ? waiting : info).push(view(n));
        return ok({ waiting, info });
      },
    },

    {
      id: "A5", method: "POST", path: /^\/api\/notices\/([a-z0-9]+)\/ack$/, level: 1,
      handle: (req, [id]) => {
        keys(req.body, []);
        ackNotice(ctx, id!);
        return noContent;
      },
    },

    {
      id: "A6", method: "GET", path: /^\/api\/projects$/, level: 1, hand: "free",
      handle: (req) => {
        const rows = db.prepare("SELECT * FROM projects WHERE server_id = ? ORDER BY created_at, rowid").all(ctx.serverId) as ProjectRow[];
        // 右腕には id・名前・基盤だけ（パスはホームの名前を含み、出口で伏せられない。許可の組も渡さない。D9a）
        return ok(req.via === "hand" ? rows.map((p) => ({ id: p.id, name: handTitle(p.name), runtime: p.runtime })) : rows.map(projectView));
      },
    },

    {
      id: "A7", method: "POST", path: /^\/api\/projects$/, level: 2, marked: true,
      handle: (req) => {
        keys(req.body, ["name", "path", "policy"]);
        const name = line(reqStr(req.body, "name"), "name", NAME_MAX);
        const path = reqStr(req.body, "path");
        if (path.length > PATH_MAX || CONTROL.test(path)) bad(`path は ${PATH_MAX} 字までで、制御文字を入れられない`);
        const policy: Policy | undefined = req.body.policy === undefined ? undefined : checkPolicy(req.body.policy, d.ruleEnv);
        const p = addProject(ctx, { name, path, ...(policy ? { policy } : {}) }, d.places, actorOf(req));
        return ok(projectView(p));
      },
    },

    {
      id: "A8", method: "PATCH", path: /^\/api\/projects\/([a-z0-9]+)$/, level: 2, marked: true,
      handle: (req, [id]) => {
        keys(req.body, ["name", "policy"]);
        const rawName = optStr(req.body, "name");
        const name = rawName === undefined ? undefined : line(rawName, "name", NAME_MAX);
        const policy = req.body.policy === undefined ? undefined : checkPolicy(req.body.policy, d.ruleEnv);
        project(id!);
        ctx.tx(() => {
          if (name !== undefined) {
            const dup = db.prepare("SELECT 1 FROM projects WHERE server_id = ? AND name = ? AND id <> ?").get(ctx.serverId, name, id!);
            if (dup) throw new CoreError(409, "project_exists", "同じ名前のプロジェクトが在る");
            db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(name, id!);
          }
          if (policy !== undefined) db.prepare("UPDATE projects SET policy = ? WHERE id = ?").run(JSON.stringify(policy), id!);
          audit(ctx, actorOf(req), "project.set", id!, { ...(name === undefined ? {} : { name }), ...(policy === undefined ? {} : { policy }) });
        });
        return ok(projectView(project(id!)));
      },
    },

    {
      id: "A9", method: "GET", path: /^\/api\/sessions$/, level: 1, hand: "free",
      handle: (req) => {
        const projectId = req.query.get("project") || undefined;
        const display = req.query.get("display") || undefined;
        if (display !== undefined && !DISPLAYS.includes(display as Display)) throw new CoreError(422, "invalid_query", "display が違う");
        const list = core.list({ ...(projectId ? { project: projectId } : {}), ...(display ? { display: display as Display } : {}) });
        return ok(req.via === "hand" ? list.map((v) => handSession(ctx, v)) : list);
      },
    },

    {
      id: "A10", method: "POST", path: /^\/api\/sessions$/, level: 1, hand: "grant",
      handle: (req) => {
        keys(req.body, ["project_id", "title", "model", "effort", "text", ...(req.via === "hand" ? ["grant"] : []), ...(req.via === "discord" ? PROOF_KEYS : [])]);
        const projectId = reqStr(req.body, "project_id");
        const rawTitle = optStr(req.body, "title");
        let title = rawTitle === undefined || rawTitle.trim() === "" ? undefined : line(rawTitle, "title", NAME_MAX);   // 空なら題を本文から作る
        let model = optNullStr(req.body, "model");
        if (typeof model === "string") model = line(model, "model", MODEL_MAX);
        let effort = optNullStr(req.body, "effort");
        if (effort !== undefined && effort !== null && !EFFORTS.includes(effort as Effort)) bad(`effort は ${EFFORTS.join("・")} か null`);
        let text = optStr(req.body, "text");
        // 右腕は札が要る。本文が在れば、Server が札からオーナーの原文を引いて添える（discord.md §2.1）
        const g = req.via === "hand" ? checkGrant(ctx, req.body.grant, project(projectId).id, "new", actorOf(req)) : undefined;
        if (g) checkHandLimit(ctx, "new", actorOf(req));   // 起こすのは 1 日 20 件（Server の台帳で数える。D9b）
        if (g && text !== undefined && text.trim() !== "") {
          title ??= text.split("\n")[0]!.replace(/\s+/g, " ").trim().slice(0, 40) || undefined;   // 題は右腕の文から（添えた原文の見出しにしない）
          text = withOriginal(g.text, text);
        }
        // 右腕が起こしたセッションの題は頭に「右腕: 」（D9a。[ で始まる題・Server の印らしい題を作らせない）
        if (g) title = (HAND_TITLE_HEAD + cleanText(title ?? "").replace(/\s+/g, " ").trim()).trim().slice(0, NAME_MAX);
        // 省いたモデル・effort は設定の既定（claude の基盤だけ。§8 の claude.model・claude.effort）
        if (project(projectId).runtime === "claude") {
          if (model === undefined) model = d.config.claude.model;
          if (effort === undefined && EFFORTS.includes(d.config.claude.effort as Effort)) effort = d.config.claude.effort;
        }
        const noted = discordCommand(req, "new");
        const r = core.createSession({
          projectId, ...(title === undefined ? {} : { title }), model: model ?? null, effort: (effort ?? null) as Effort | null,
          ...(text === undefined ? {} : { text }),
        }, actorOf(req));
        noted(r.session.id);
        if (g) {
          consumeGrant(ctx, g, r.session.id, r.turn?.id ?? null, "new", actorOf(req));
          handUse(ctx, "new");
        }
        return ok({ session: r.session, ...(r.turn ? { turn: turnView(r.turn) } : {}) });
      },
    },

    {
      id: "A11", method: "GET", path: /^\/api\/sessions\/([a-z0-9]+)$/, level: 1, hand: "free",
      handle: (req, [id]) => {
        session(id!);
        const rows = db.prepare("SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at, rowid").all(id!) as ApprovalRow[];
        const t = lastTurn(db, id!);
        // 右腕には出口を通した形だけ（承認の入力・要約・生の行を渡さない。hand-view.ts）
        if (req.via === "hand") return ok({ session: handSession(ctx, core.view(id!)), approvals: rows.map(handApproval), ...(t ? { turn: handTurn(ctx, t) } : {}) });
        return ok({ session: core.view(id!), approvals: rows.map(approvalView), ...(t ? { turn: turnView(t) } : {}) });
      },
    },

    {
      id: "A12", method: "GET", path: /^\/api\/sessions\/([a-z0-9]+)\/lines$/, level: 1, hand: "free",
      handle: (req, [id]) => {
        session(id!);
        const after = intParam(req.query, "after");
        const before = intParam(req.query, "before");
        const limit = Math.min(Math.max(intParam(req.query, "limit") ?? LINES_DEFAULT, 1), LINES_MAX);
        const cols = "seq, turn_id, kind, body, created_at";
        let rows: Omit<LineRow, "session_id">[];
        if (after !== undefined) {
          // 後ろへ読む: after より後を古い順に
          rows = db.prepare(`SELECT ${cols} FROM lines WHERE session_id = ? AND seq > ? AND (? IS NULL OR seq < ?) ORDER BY seq LIMIT ?`)
            .all(id!, after, before ?? null, before ?? null, limit + 1) as typeof rows;
        } else {
          // 前へ読む（既定は最新）: before より前の新しい物から limit 行を、古い順に並べ直す
          rows = db.prepare(`SELECT ${cols} FROM lines WHERE session_id = ? AND (? IS NULL OR seq < ?) ORDER BY seq DESC LIMIT ?`)
            .all(id!, before ?? null, before ?? null, limit + 1) as typeof rows;
        }
        const more = rows.length > limit;
        rows = rows.slice(0, limit);
        if (after === undefined) rows.reverse();
        if (req.via === "hand") return ok({ lines: handLines(ctx, rows), more });   // 右腕には絞った行だけ（hand-view.ts）
        return ok({ lines: rows.map(lineView), more });
      },
    },

    {
      id: "A13", method: "POST", path: /^\/api\/sessions\/([a-z0-9]+)\/messages$/, level: 1, hand: "grant",
      handle: (req, [id]) => {
        keys(req.body, ["text", ...(req.via === "hand" ? ["grant"] : []), ...(req.via === "discord" ? PROOF_KEYS : [])]);
        const text = reqStr(req.body, "text");
        if (req.via !== "hand") {
          session(id!);
          const noted = discordCommand(req, "send");
          const turn = core.send(id!, text, actorOf(req));
          noted(id!);
          return ok({ turn: turnView(turn) });
        }
        const g = checkGrant(ctx, req.body.grant, session(id!).project_id, "send", actorOf(req));
        checkHandLimit(ctx, "send", actorOf(req));   // 送るは 1 時間 20 回（Server の台帳で数える。D9b）
        const turn = core.send(id!, withOriginal(g.text, text), actorOf(req));
        consumeGrant(ctx, g, id!, turn.id, "send", actorOf(req));
        handUse(ctx, "send");
        return ok({ turn: turnView(turn) });
      },
    },

    {
      id: "A14", method: "POST", path: /^\/api\/sessions\/([a-z0-9]+)\/stop$/, level: 1, hand: "free",
      handle: async (req, [id]) => {
        keys(req.body, req.via === "hand" ? ["turn"] : req.via === "discord" ? PROOF_KEYS : []);
        // 右腕は、そのターンの元の発言（道具の層が付ける turn = 発言の id）を Server が照らす（PR #93 のレビュー）。
        // 報告で起きたターンは、報告したそのセッションだけ止められる。オーナーの発言のターンは今までどおり。知らない・返した後は断る
        if (req.via === "hand") {
          const t = typeof req.body.turn === "string" ? d.relay.turnOf(req.body.turn) : null;
          if (!t) throw new CoreError(403, "hand_turn_unknown", "右腕のターンが分からない（終わったターン・渡していない発言）");
          if (t.kind === "event" && t.sessionId !== session(id!).id) {
            audit(ctx, actorOf(req), "hand.stop_refuse", id!, { reason: "not_reported_session" });
            throw new CoreError(403, "stop_scope", "報告で起きたターンでは、報告したセッションのほかは止められない");
          }
        }
        if (req.via === "discord") {
          session(id!);
          const noted = discordCommand(req, "stop");
          const stopped = await core.stopSession(id!, actorOf(req));
          noted(id!);
          return ok({ session: stopped });
        }
        return ok({ session: await core.stopSession(id!, actorOf(req)) });
      },
    },

    {
      id: "A15", method: "POST", path: /^\/api\/sessions\/([a-z0-9]+)\/continue$/, level: 1, hand: "grant",
      handle: (req, [id]) => {
        keys(req.body, req.via === "hand" ? ["grant"] : []);
        if (req.via !== "hand") return ok({ turn: turnView(core.continue(id!, actorOf(req))) });
        // 続けるは本文が無い（resume の決まった文か元の prompt）ので、原文は添えない。札は検べて 1 回使う
        const g = checkGrant(ctx, req.body.grant, session(id!).project_id, "continue", actorOf(req));
        checkHandLimit(ctx, "send", actorOf(req));   // 続けるも送りに数える（D9b）
        const turn = core.continue(id!, actorOf(req));
        consumeGrant(ctx, g, id!, turn.id, "continue", actorOf(req));
        handUse(ctx, "send");
        return ok({ turn: turnView(turn) });
      },
    },

    {
      id: "A16", method: "POST", path: /^\/api\/sessions\/([a-z0-9]+)\/cancel-retry$/, level: 1,
      handle: (req, [id]) => {
        keys(req.body, []);
        return ok({ session: core.cancelRetry(id!, actorOf(req)) });
      },
    },

    { id: "A17", method: "GET", path: /^\/api\/approvals\/([a-z0-9]+)$/, level: 1, handle: (_req, [id]) => ok(approvalView(approval(id!))) },

    {
      id: "A18", method: "POST", path: /^\/api\/approvals\/([a-z0-9]+)\/decision$/, level: 2, marked: "gate",
      handle: (req, [id]) => {
        const PROOF = ["actor_user_id", "message_id", "input_sha256"];
        const b = req.body;
        keys(req.body, ["behavior", "answers", "message", "confirm", ...(req.via === "discord" ? [...PROOF, "pin"] : [])]);
        // via=discord は押した人・カードの投稿・input のハッシュが必須（discord.md §3.4）。欠け・形違いも gate が 403 にして audit に残す
        let discord: DiscordProof | undefined;
        if (req.via === "discord") {
          const field = (k: string): string | undefined => (typeof b[k] === "string" && b[k] !== "" && (b[k] as string).length <= 64 ? b[k] as string : undefined);
          discord = { actorUserId: field("actor_user_id"), messageId: field("message_id"), inputSha256: field("input_sha256") };
        }
        if (b.confirm !== undefined && typeof b.confirm !== "boolean") bad("confirm は真偽値");
        if (b.message !== undefined && (typeof b.message !== "string" || b.message.length > MESSAGE_MAX)) bad(`message は ${MESSAGE_MAX} 字までの文字列`);
        // PIN（D8。discord.md §6）は via=discord で危険の印の付いた承認を許す時だけ。ほかに付いて来たら 422（値は文に入れない）
        if (b.pin !== undefined) {
          const row = getApproval(ctx, id!);
          if (b.behavior !== "allow" || !row || row.danger !== 1) bad("pin は危険の印の付いた承認を許す時だけ");
          if (typeof b.pin !== "string" || b.pin.length > PIN_MAX * 2) bad("pin は文字列");
        }
        const pin = b.pin as string | undefined;
        const decided = d.gate.decide(id!, {
          behavior: b.behavior as "allow" | "deny",
          ...(b.confirm === undefined ? {} : { confirm: b.confirm as boolean }),
          ...(b.answers === undefined ? {} : { answers: b.answers }),
          ...(b.message === undefined ? {} : { message: b.message as string }),
        }, {
          ...actorOf(req), turn: req.turn ?? null, ...(req.origin ? { origin: req.origin } : {}), ...(discord ? { discord } : {}),   // 印・要求元・Discord の照合は gate が断る（audit に残す）
          // via=discord の危険の印の allow は、3 項目・confirm の後に PIN の照合（未設定・閉じた・無い・違い は 403。違えた数は台帳に残る）
          ...(req.via === "discord" ? { check: (row: ApprovalRow) => (b.behavior === "allow" && row.danger === 1 ? checkPin(ctx, row.id, pin, actorOf(req)) : null) } : {}),
        });
        return ok(approvalView(decided));
      },
    },

    {
      // カードの登録（discord.md §3.4）。口がカードを出した直後に。先勝ち・1 承認に 1 つ（分けた通は最後の通）
      id: "A26", method: "POST", path: /^\/api\/approvals\/([a-z0-9]+)\/card$/, level: 2, only: "socket", door: true,
      handle: (req, [id]) => {
        keys(req.body, ["message_id", "content_sha256"]);
        const messageId = reqStr(req.body, "message_id");
        const contentSha256 = reqStr(req.body, "content_sha256");
        if (!DISCORD_ID.test(messageId)) bad("message_id は数字だけ（20 桁まで）");
        if (!SHA256_HEX.test(contentSha256)) bad("content_sha256 は 16 進の小文字 64 字");
        d.gate.registerCard(id!, { messageId, contentSha256 }, actorOf(req));
        return noContent;
      },
    },

    {
      // 口が起動時に読む（discord.md §3.4。via=discord だけ）。設定ファイルが正で、API からは書けない
      id: "A27", method: "GET", path: /^\/api\/discord\/config$/, level: 2, only: "socket", door: true,
      handle: () => ok({ owner_user_id: d.config.discord.owner_user_id, guild_id: d.config.discord.guild_id }),
    },

    {
      // 止め手（discord.md §6）: san discord off|on。ソケットの普通のシェルからだけ（turn・discord・hand・分からない → 403）
      // 要求元が分からない時も止める側（enabled:false）だけは受ける（見分けが壊れた時の退き先）
      id: "A28", method: "POST", path: /^\/api\/discord$/, level: 2, only: "socket", marked: true, unknownOk: true,
      handle: async (req) => {
        keys(req.body, ["enabled"]);
        if (typeof req.body.enabled !== "boolean") bad("enabled は真偽値");
        const enabled = req.body.enabled;
        if (enabled && req.origin?.kind === "unknown") throw new CoreError(403, "origin_unknown", "要求元を確かめられなかったので、開ける側は受けない（止める側は受ける）");
        const unknown = req.origin?.kind === "unknown";
        // 要求元が分からない止める側は、既に off なら何もしない（audit も systemctl も無し）
        if (unknown && !discordEnabled(ctx)) return ok({ enabled, stopped: [], failed: [] });
        setDiscordEnabled(ctx, enabled, actorOf(req), unknown ? { origin: "unknown" } : {});
        const units = enabled ? { stopped: [], failed: [] } : await d.doors.stop();
        return ok({ enabled, stopped: units.stopped, failed: units.failed });
      },
    },

    // PIN（D8。discord.md §6）: 決める・消す・開ける・状態。ソケットの普通のシェルからだけ（turn・discord・hand・分からない → 403。TCP には無い）。
    // 値は台帳に scrypt の値だけ。応答・audit・誤りの文に値を出さない
    { id: "A31", method: "GET", path: /^\/api\/pin$/, level: 2, only: "socket", marked: true, handle: () => ok(pinStatus(ctx)) },
    {
      id: "A32", method: "POST", path: /^\/api\/pin$/, level: 2, only: "socket", marked: true,
      handle: (req) => {
        keys(req.body, ["pin"]);
        if (typeof req.body.pin !== "string") bad("pin は文字列");
        setPin(ctx, req.body.pin, actorOf(req));
        return ok(pinStatus(ctx));
      },
    },
    {
      id: "A33", method: "DELETE", path: /^\/api\/pin$/, level: 2, only: "socket", marked: true,
      handle: (req) => {
        keys(req.body, []);
        clearPin(ctx, actorOf(req));
        return ok(pinStatus(ctx));
      },
    },
    {
      id: "A34", method: "POST", path: /^\/api\/pin\/unlock$/, level: 2, only: "socket", marked: true,
      handle: (req) => {
        keys(req.body, []);
        unlockPin(ctx, actorOf(req));
        return ok(pinStatus(ctx));
      },
    },

    {
      // 札を出す（discord.md §2.1。D2b）。口が、オーナーの発言を右腕に渡す時に。Server も発言の主を設定の owner と照合する
      // project_id: プロジェクトの channel の発言ならそのプロジェクト、#右腕 なら null（登録済みの全部）
      id: "A29", method: "POST", path: /^\/api\/grants$/, level: 2, only: "socket", door: true,
      handle: (req) => {
        keys(req.body, ["actor_user_id", "message_id", "text", "project_id"]);
        const actorUserId = reqStr(req.body, "actor_user_id");
        const messageId = reqStr(req.body, "message_id");
        const text = reqStr(req.body, "text");
        const projectId = optNullStr(req.body, "project_id") ?? null;
        if (!DISCORD_ID.test(actorUserId)) bad("actor_user_id は数字だけ（20 桁まで）");
        if (!DISCORD_ID.test(messageId)) bad("message_id は数字だけ（20 桁まで）");
        if (text.length > GRANT_TEXT_MAX) bad(`text は ${GRANT_TEXT_MAX} 字まで`);
        return ok(issueGrant(ctx, d.config.discord.owner_user_id, { actorUserId, messageId, text, projectId }, actorOf(req)));
      },
    },

    {
      // 札の失効（discord.md §2.1）。右腕の unit の送り手が、そのターンの result を受けた時に。右腕だけ
      id: "A30", method: "POST", path: /^\/api\/grants\/end$/, level: 2, only: "socket", hand: "only",
      handle: (req) => {
        keys(req.body, ["grant"]);
        endGrant(ctx, reqStr(req.body, "grant"), actorOf(req));
        return noContent;
      },
    },

    // 口と右腕の受け渡し（D9a。discord.md §1・§2。hand-relay.ts）。口が積み（A35）、右腕が受け取り（A36）、右腕が返し（A37）、口が受け取る（A38）
    {
      id: "A35", method: "POST", path: /^\/api\/hand\/messages$/, level: 2, only: "socket", door: true,
      handle: (req) => {
        keys(req.body, ["message_id", "channel_id", "text", "grant", "project_id", "session_id"]);
        const messageId = reqStr(req.body, "message_id");
        const channelId = reqStr(req.body, "channel_id");
        const text = reqStr(req.body, "text");
        const grant = reqStr(req.body, "grant");
        if (!DISCORD_ID.test(messageId)) bad("message_id は数字だけ（20 桁まで）");
        if (!DISCORD_ID.test(channelId)) bad("channel_id は数字だけ（20 桁まで）");
        if (!GRANT_HEX.test(grant)) bad("grant は 16 進の小文字 32 字");
        if (text.length > GRANT_TEXT_MAX + 100) bad(`text は ${GRANT_TEXT_MAX} 字まで`);
        const projectId = optNullStr(req.body, "project_id") ?? null;
        const sessionId = optNullStr(req.body, "session_id") ?? null;
        let head = "[場所=右腕]";
        try {
          // 札を Server で引き、同じ発言・同じ場所かを照らす。右腕に渡す本文は札の行（Server が持つ原文）から取る
          const original = relayGrant(ctx, grant, { messageId, text, projectId }, actorOf(req));
          if (sessionId !== null) {
            const s = session(sessionId);
            if (projectId !== null && s.project_id !== projectId) bad("session_id が project_id のセッションでない");
            head = `[場所=project:${placeName(project(s.project_id).name)} session:${s.id}]`;
          } else if (projectId !== null) {
            head = `[場所=project:${placeName(project(projectId).name)}]`;
          }
          d.relay.enqueue({ messageId, channelId, text: `${head}\n${cleanText(original)}`, grant });
        } catch (e) {
          // 積めない時は札をその場で失効させる（右腕に渡らなかった札を残さない）
          try { endGrant(ctx, grant, actorOf(req)); } catch { /* 知らない札 */ }
          throw e;
        }
        return ok({ queued: true }, 202);
      },
    },
    {
      id: "A36", method: "GET", path: /^\/api\/hand\/messages$/, level: 2, only: "socket", hand: "only",
      handle: async (req) => ok({ messages: await d.relay.takeMessages(waitOf(req), closedOf(req)) }),
    },
    {
      id: "A37", method: "POST", path: /^\/api\/hand\/replies$/, level: 2, only: "socket", hand: "only",
      handle: (req) => {
        keys(req.body, ["reply_to", "text", "unavailable"]);
        const replyTo = reqStr(req.body, "reply_to");
        const text = optStr(req.body, "text");
        const unavailable = req.body.unavailable;
        if (unavailable !== undefined && !UNAVAILABLE.includes(unavailable as Unavailable)) bad(`unavailable は ${UNAVAILABLE.join("・")}`);
        if ((text === undefined || text.trim() === "") === (unavailable === undefined)) bad("text か unavailable のどちらか 1 つ");
        // 出来事起点の報告の返事は、鳴らすかを Server が決める（表は src/core/ring.ts。D11）: 続きを送らなかった終わりの報告だけ鳴らす
        const ev = d.relay.eventOf(replyTo);
        const mention = ev ? ringOf(ev.ring, { followed: ev.grant !== null && followUsed(ctx, ev.grant) }) === "mention" : undefined;
        d.relay.reply({ replyTo, ...(text === undefined ? {} : { text }), ...(unavailable === undefined ? {} : { unavailable: unavailable as Unavailable }), ...(mention === undefined ? {} : { mention }) });
        return noContent;
      },
    },
    {
      // 右腕の 1 行の知らせ（D9b。会話を引き継げなかった時など）。文は Server の決まった物だけ（右腕の文は渡せない）。#右腕 に出る
      id: "A39", method: "POST", path: /^\/api\/hand\/notes$/, level: 2, only: "socket", hand: "only",
      handle: (req) => {
        keys(req.body, ["note"]);
        const note = reqStr(req.body, "note");
        if (!Object.hasOwn(HAND_NOTES, note)) bad(`note は ${Object.keys(HAND_NOTES).join("・")}`);
        // 連打の上限（1 時間に HAND_NOTES_PER_HOUR 回）。超えたら黙って捨てる
        const now = ctx.clock.now();
        while (notesAt.length > 0 && notesAt[0]! <= now - 60 * 60_000) notesAt.shift();
        if (notesAt.length >= HAND_NOTES_PER_HOUR) return noContent;
        notesAt.push(now);
        audit(ctx, actorOf(req), "hand.note", "hand", { note });
        d.relay.note(HAND_NOTES[note as HandNote]);
        return noContent;
      },
    },
    {
      // /san full（D11。docs/design/discord.md §1.1・§3.2 の (3)）: ターンの全文（返事の本文の全部）。口だけ（押した本人にだけ見える返事に出す。出口は口が掛ける）。
      // 秘密の置き場を読んだかもしれないターン（hand-view.ts の secretTurns）は本文を返さない（withheld。CLI の san read で）。終わっていないターンは 409
      id: "A40", method: "GET", path: /^\/api\/sessions\/([a-z0-9]+)\/full$/, level: 2, only: "socket", door: true,
      handle: (req, [id]) => {
        session(id!);
        const turnId = req.query.get("turn") || undefined;
        const t = turnId === undefined ? lastTurn(db, id!) : getTurn(db, turnId);
        if (!t || t.session_id !== id) throw new CoreError(404, "not_found", "ターンが無い");
        if (!ENDED_TURN.includes(t.status)) throw new CoreError(409, "turn_active", "終わっていないターンの全文は出さない（終わってから）");
        if (secretTurns(ctx, [t.id]).has(t.id)) return ok({ turn_id: t.id, status: t.status, withheld: "secret" });
        const rows = db.prepare("SELECT body FROM lines WHERE turn_id = ? AND kind = 'assistant' ORDER BY seq").all(t.id) as { body: string }[];
        const text = rows.map((r) => (json(r.body) as { text?: unknown } | null)?.text).filter((x): x is string => typeof x === "string" && x !== "").join("\n\n");
        return ok({ turn_id: t.id, status: t.status, text, chars: [...text].length });
      },
    },
    {
      // 毎朝の記録（D11。src/core/daily.ts）。date を省くと最後に作った記録（無ければ今作る）。作っていない過去の日は、その場で数える（台帳には書かない）
      id: "A41", method: "GET", path: /^\/api\/reports\/daily$/, level: 1,
      handle: (req) => {
        const date = req.query.get("date") || undefined;
        const tz = d.config.timezone;
        if (date === undefined) {
          ensureReport(ctx, d.ruleEnv, tz);
          const r = latestReport(ctx);
          return ok({ report: r ? reportView(r, true) : null });
        }
        if (!DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
          throw new CoreError(422, "invalid_query", "date は YYYY-MM-DD");
        }
        if (date > dueDay(ctx.clock.now(), tz)) throw new CoreError(422, "invalid_query", "まだ記録の時刻が来ていない日");
        const stored = storedReport(ctx, date);
        if (stored) return ok({ report: reportView(stored, true) });
        const w = windowOf(date, tz);
        return ok({ report: reportView({ date, from_at: w.from, to_at: w.to, counts: dailyCounts(ctx, d.ruleEnv, w.from, w.to), created_at: ctx.clock.now(), posted_at: null }, false) });
      },
    },
    {
      // 口が #右腕 に出す前の印（D11）。先に印を付ける（2 回出さない）。もう印が在れば 409
      id: "A42", method: "POST", path: /^\/api\/reports\/daily\/(\d{4}-\d{2}-\d{2})\/posted$/, level: 2, only: "socket", door: true,
      handle: (req, [date]) => {
        keys(req.body, []);
        if (!storedReport(ctx, date!)) throw new CoreError(404, "not_found", "その日の記録が無い");
        if (!claimReport(ctx, date!)) throw new CoreError(409, "already_posted", "もう出した");
        return noContent;
      },
    },
    {
      id: "A38", method: "GET", path: /^\/api\/hand\/replies$/, level: 2, only: "socket", door: true,
      handle: async (req) => {
        // 右腕が来なくなった時の、返事の無い発言（口が「右腕は今答えられない」を出す）。札は失効させる
        for (const g of d.relay.sweep()) {
          try { endGrant(ctx, g, actorOf(req)); } catch { /* 知らない札 */ }
        }
        return ok({ replies: await d.relay.takeReplies(waitOf(req), closedOf(req)), hand_alive: d.relay.alive() });
      },
    },

    {
      id: "A19", method: "GET", path: /^\/api\/events$/, level: 1,
      handle: (req) => {
        const last = req.raw.headers["last-event-id"];
        d.hub.open(req.res, typeof last === "string" ? last : undefined, req.headers);
        return null;
      },
    },

    { id: "A20", method: "GET", path: /^\/api\/cache-check$/, level: 1, handle: () => ok(core.cacheCheck()) },

    {
      id: "A21", method: "POST", path: /^\/api\/devices\/pair$/, level: 1, marked: true,
      handle: (req) => {
        keys(req.body, ["code", "label"]);
        const code = reqStr(req.body, "code");
        if (code.length > CODE_MAX) bad(`code は ${CODE_MAX} 字まで`);
        const label = line(reqStr(req.body, "label"), "label", LABEL_MAX);
        if (!d.pairing.consume(code)) throw new CoreError(403, "bad_code", "合言葉が違うか、切れたか、使用済み");
        const { token } = d.devices.create(label, actorOf(req));
        return { status: 204, headers: { "Set-Cookie": deviceCookie(token) } };
      },
    },

    { id: "A22", method: "GET", path: /^\/api\/devices$/, level: 2, marked: true, handle: (req) => ok(d.devices.list(req.device?.id ?? null)) },

    {
      id: "A23", method: "DELETE", path: /^\/api\/devices\/([a-z0-9]+)$/, level: 2, marked: true,
      handle: (req, [id]) => {
        d.devices.revoke(id!, actorOf(req));
        return noContent;
      },
    },

    {
      id: "A24", method: "POST", path: /^\/api\/devices\/pair-code$/, level: 2, only: "socket", marked: true,
      handle: (req) => {
        keys(req.body, []);
        const { code, expiresAt } = d.pairing.issue();
        const origin = d.config.public_origin || `http://127.0.0.1:${d.port()}`;
        audit(ctx, actorOf(req), "device.pair_code", "pairing", { expires_at: expiresAt });
        return ok({ code, url: `${origin}/#pair=${code}`, expires_at: expiresAt });
      },
    },

    {
      id: "A25", method: "GET", path: /^\/(?:assets\/[^/]+)?$/, level: 1, only: "tcp",
      handle: (req) => {
        const file = readStatic(d.webDir, new URL(req.raw.url ?? "/", "http://x").pathname);
        if (!file) throw new CoreError(404, "not_found", "無い");
        return { status: 200, raw: file, headers: { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY", "Cache-Control": "no-cache" } };
      },
    },
  ];
}
