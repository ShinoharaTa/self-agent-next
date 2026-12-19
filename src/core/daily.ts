// 毎朝の記録（docs/design/discord.md §6 の 1「毎朝、前日の分類器が通した push・マージ・外への書き込みの数、断った数、カードの答えを 1 通」・§8 の D11）。
// 数えるのは Server（ここ）。口は出された行を `#右腕` に出すだけ（鳴らさない）。CLI は san report で同じ物を見る。
// - 時刻: 設定の timezone（null = 機械の時刻帯）の DAILY_HOUR 時（設計に時刻が無いので 08:00）。窓は前の日の同じ時刻からその時刻まで（暦で。夏時間の境の日は 23・25 時間）
// - 1 日に 1 行（daily_reports。007-daily）。Server が落ちていて時刻を過ぎた時は、上がった後に最後の時刻の分を 1 回だけ作る（抜けた日は遡らない）。
//   台帳を作った（入れた）時より前に終わる窓は作らない（最初の記録は入れた後の最初の時刻）
// - 数え方:
//   - セッション・ターン: 窓の中に作ったターンの数と、そのセッションの数（窓の中に作ったセッションの数も）。終わり方の内訳
//   - 分類器が通した push・マージ・作業フォルダの外への書き込み: 窓の中の道具の行（kind 'tool'・ok）に、判定（src/approvals/rules.ts の judge）を
//     掛け直す。行には入力の要約（Bash は命令の頭 200 字・Edit などはパス）しか無いので、その要約を入力にする（実行時に kinds を記録していない）。
//     カードに残す型に当たる物（keepsCard）と、同じターンで許したカードの入力と要約が同じ物はカードの答えに数え、ここには数えない。
//     push = vcs の型で命令に `git … push`、マージ = vcs の型で `gh … pr merge`、外への書き込み = outside の型
//   - 分類器が断った: 窓の中の system の行「分類器が止めた: …」の数
//   - カード: 窓の中に出来た承認・質問の数と答え（許した・断った・時間切れ・取り消し・待ち）。許した・断ったは入口（Discord・CLI ほか）ごと
//   - PIN: 違えた数（audit の approval.refuse_pin の pin_wrong・pin_wrong_locked）と閉じた数（pin.lock）
//   - 右腕: 続きの送りの数（続きの札の使用）・上限に当たった数（audit の hand.limit）・捨てた報告の数（audit の hand.report_drop）
// - 0 件の日は「動きなし」の 1 行（設計に無いので、指示のとおり）
import { keepsCard } from "../approvals/gate.ts";
import { judge, type RuleEnv } from "../approvals/rules.ts";
import type { Ctx } from "./store.ts";

export const DAILY_HOUR = 8;
export const DAY_MS = 24 * 60 * 60_000;
export const COMMANDS_KEEP_MS = 7 * DAY_MS;   // discord_commands の行を残す長さ
const SUMMARY_MAX = 200;   // 道具の行の要約の長さ（runtime/claude/adapter.ts の summarize と同じ）
const EDITS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PUSH = /(^|[\s;&|(])git\b[^;&|]*\spush\b/;
const MERGE = /(^|[\s;&|(])gh\b[^;&|]*\spr\s+merge\b/;
const DENIED_LINE = "分類器が止めた";

export type DailyCounts = {
  sessions: number; sessions_new: number; turns: number;
  ends: { done: number; failed: number; interrupted: number; stopped: number; quota_wait: number };
  classifier: { push: number; merge: number; outside: number; denied: number };
  cards: {
    total: number; questions: number; allowed: number; denied: number; expired: number; cancelled: number; pending: number;
    allowed_by: { discord: number; cli: number; other: number }; denied_by: { discord: number; cli: number; other: number };
  };
  pin: { wrong: number; locked: number };
  hand: { follow_sends: number; limits: number; reports_dropped: number };
};

export type DailyReport = { date: string; from_at: number; to_at: number; counts: DailyCounts; created_at: number; posted_at: number | null };

// ---- 時刻 ----

function parts(at: number, timezone: string | null): Record<string, string> {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone ?? undefined, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  });
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value]));
}

// その時刻の、時刻帯の UTC からのずれ（ms）
function offsetMs(at: number, timezone: string | null): number {
  const m = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(parts(at, timezone).timeZoneName ?? "GMT");
  if (!m || m[1] === undefined) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}

// 時刻帯での YYYY-MM-DD
export function localDay(at: number, timezone: string | null): string {
  const p = parts(at, timezone);
  return `${p.year}-${p.month}-${p.day}`;
}

// 時刻帯での、その日の hour 時の時刻（ms）
export function localAt(date: string, hour: number, timezone: string | null): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, hour);
  let t = guess - offsetMs(guess, timezone);
  const again = guess - offsetMs(t, timezone);   // 夏時間の境
  if (again !== t) t = again;
  return t;
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// now までに来た最後の記録の日（今日の DAILY_HOUR を過ぎていれば今日、まだなら昨日）
export function dueDay(now: number, timezone: string | null): string {
  const today = localDay(now, timezone);
  return localAt(today, DAILY_HOUR, timezone) <= now ? today : addDays(today, -1);
}

export function windowOf(date: string, timezone: string | null): { from: number; to: number } {
  // 暦で: 前の日の DAILY_HOUR 時 〜 その日の DAILY_HOUR 時（夏時間の境の日は 23・25 時間）
  return { from: localAt(addDays(date, -1), DAILY_HOUR, timezone), to: localAt(date, DAILY_HOUR, timezone) };
}

// ---- 数える ----

// 道具の行の要約（runtime/claude/adapter.ts の summarize と同じ形。カードの入力と道具の行を突き合わせる）
function summarize(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.notebook_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  return (typeof v === "string" ? v : JSON.stringify(input)).replace(/\s+/g, " ").trim().slice(0, SUMMARY_MAX);
}

function json(s: string | null): Record<string, unknown> {
  if (s === null) return {};
  try {
    const v = JSON.parse(s) as unknown;
    return typeof v === "object" && v !== null ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function dailyCounts(ctx: Ctx, env: RuleEnv, from: number, to: number): DailyCounts {
  const db = ctx.db;
  const sid = ctx.serverId;
  const n = (sql: string, ...args: (string | number)[]): number => (db.prepare(sql).get(sid, ...args) as { n: number }).n;

  const turns = db.prepare(
    `SELECT t.status, t.session_id FROM turns t JOIN sessions s ON s.id = t.session_id WHERE s.server_id = ? AND t.created_at >= ? AND t.created_at < ?`,
  ).all(sid, from, to) as { status: string; session_id: string }[];
  const ends = { done: 0, failed: 0, interrupted: 0, stopped: 0, quota_wait: 0 };
  for (const t of turns) if (Object.hasOwn(ends, t.status)) ends[t.status as keyof typeof ends]++;

  // 許したカード（同じターン・同じ道具・同じ要約の物は分類器でなくカードが通した）
  const allowedCards = new Map<string, number>();
  for (const a of db.prepare(
    "SELECT turn_id, tool, input FROM approvals WHERE server_id = ? AND kind = 'permission' AND status = 'allowed' AND created_at >= ? AND created_at < ?",
  ).all(sid, from - DAY_MS, to) as { turn_id: string; tool: string; input: string }[]) {
    const k = `${a.turn_id}\u0000${a.tool}\u0000${summarize(json(a.input))}`;
    allowedCards.set(k, (allowedCards.get(k) ?? 0) + 1);
  }
  const classifier = { push: 0, merge: 0, outside: 0, denied: 0 };
  const tools = db.prepare(
    `SELECT l.turn_id, l.body, p.path FROM lines l JOIN sessions s ON s.id = l.session_id JOIN projects p ON p.id = s.project_id
     WHERE s.server_id = ? AND l.kind = 'tool' AND l.created_at >= ? AND l.created_at < ? ORDER BY l.seq`,
  ).all(sid, from, to) as { turn_id: string | null; body: string; path: string }[];
  for (const l of tools) {
    const b = json(l.body);
    const name = typeof b.name === "string" ? b.name : "";
    const summary = typeof b.summary === "string" ? b.summary : "";
    if (b.ok !== true || summary === "" || (name !== "Bash" && !EDITS.has(name))) continue;
    const k = `${l.turn_id}\u0000${name}\u0000${summary}`;
    const carded = allowedCards.get(k) ?? 0;
    if (carded > 0) {
      allowedCards.set(k, carded - 1);
      continue;
    }
    const v = judge({ cwd: l.path, policy: {}, tool: name, input: name === "Bash" ? { command: summary } : { file_path: summary } }, env);
    if (keepsCard(v)) continue;
    if (v.kinds.includes("vcs") && name === "Bash") {
      if (PUSH.test(summary)) classifier.push++;
      if (MERGE.test(summary)) classifier.merge++;
    }
    if (v.kinds.includes("outside")) classifier.outside++;
  }
  classifier.denied = n(
    `SELECT COUNT(*) AS n FROM lines l JOIN sessions s ON s.id = l.session_id
     WHERE s.server_id = ? AND l.kind = 'system' AND l.created_at >= ? AND l.created_at < ? AND json_extract(l.body, '$.text') LIKE ?`,
    from, to, `${DENIED_LINE}%`,
  );

  const cards: DailyCounts["cards"] = {
    total: 0, questions: 0, allowed: 0, denied: 0, expired: 0, cancelled: 0, pending: 0,
    allowed_by: { discord: 0, cli: 0, other: 0 }, denied_by: { discord: 0, cli: 0, other: 0 },
  };
  for (const a of db.prepare("SELECT kind, status, via FROM approvals WHERE server_id = ? AND created_at >= ? AND created_at < ?").all(sid, from, to) as
    { kind: string; status: string; via: string | null }[]) {
    cards.total++;
    if (a.kind === "question") cards.questions++;
    const by = a.via === "discord" ? "discord" : a.via === "cli" ? "cli" : "other";
    if (a.status === "allowed") {
      cards.allowed++;
      cards.allowed_by[by]++;
    } else if (a.status === "denied") {
      cards.denied++;
      cards.denied_by[by]++;
    } else if (a.status === "expired") cards.expired++;
    else if (a.status === "cancelled") cards.cancelled++;
    else if (a.status === "pending") cards.pending++;
  }

  return {
    sessions: new Set(turns.map((t) => t.session_id)).size,
    sessions_new: n("SELECT COUNT(*) AS n FROM sessions WHERE server_id = ? AND created_at >= ? AND created_at < ?", from, to),
    turns: turns.length,
    ends,
    classifier,
    cards,
    pin: {
      wrong: n(`SELECT COUNT(*) AS n FROM audit WHERE server_id = ? AND action = 'approval.refuse_pin' AND json_extract(detail, '$.reason') IN ('pin_wrong', 'pin_wrong_locked') AND at >= ? AND at < ?`, from, to),
      locked: n("SELECT COUNT(*) AS n FROM audit WHERE server_id = ? AND action = 'pin.lock' AND at >= ? AND at < ?", from, to),
    },
    hand: {
      follow_sends: n(
        `SELECT COUNT(*) AS n FROM grant_uses u JOIN grants g ON g.token_sha256 = u.token_sha256
         WHERE g.server_id = ? AND g.kind = 'follow' AND u.at >= ? AND u.at < ?`, from, to),
      limits: n("SELECT COUNT(*) AS n FROM audit WHERE server_id = ? AND action = 'hand.limit' AND at >= ? AND at < ?", from, to),
      reports_dropped: n("SELECT COUNT(*) AS n FROM audit WHERE server_id = ? AND action = 'hand.report_drop' AND at >= ? AND at < ?", from, to),
    },
  };
}

export function isQuiet(c: DailyCounts): boolean {
  return c.turns === 0 && c.sessions_new === 0 && c.classifier.denied === 0 && c.cards.total === 0
    && c.pin.wrong === 0 && c.pin.locked === 0 && c.hand.follow_sends === 0 && c.hand.limits === 0 && c.hand.reports_dropped === 0;
}

// 出す行（口と CLI は同じ物を出す）
export function dailyLines(r: Pick<DailyReport, "date" | "from_at" | "to_at" | "counts">, timezone: string | null): string[] {
  const at = (t: number): string => {
    const p = parts(t, timezone);
    return `${p.month}/${p.day} ${p.hour}:${p.minute}`;
  };
  const head = `【毎朝の記録】${at(r.from_at)} 〜 ${at(r.to_at)}（${timezone ?? "機械の時刻帯"}）`;
  const c = r.counts;
  if (isQuiet(c)) return [head, "動きなし"];
  const by = (x: { discord: number; cli: number; other: number }): string =>
    [x.discord > 0 ? `Discord ${x.discord}` : "", x.cli > 0 ? `CLI ${x.cli}` : "", x.other > 0 ? `ほか ${x.other}` : ""].filter((s) => s !== "").join("・");
  const paren = (s: string): string => (s === "" ? "" : `（${s}）`);
  return [
    head,
    `セッション ${c.sessions}（新しく ${c.sessions_new}）· ターン ${c.turns}（終わり ${c.ends.done}・誤り ${c.ends.failed}・中断 ${c.ends.interrupted}・止めた ${c.ends.stopped}・枠待ち ${c.ends.quota_wait}）`,
    `分類器が通した: push ${c.classifier.push} · マージ ${c.classifier.merge} · 作業フォルダの外への書き込み ${c.classifier.outside}（概数。道具の行の要約に判定を掛け直した数。口が捨てた進み具合の投稿は含まない）`,
    `分類器が断った: ${c.classifier.denied}`,
    `カード ${c.cards.total}（質問 ${c.cards.questions}）: 許した ${c.cards.allowed}${paren(by(c.cards.allowed_by))} · 断った ${c.cards.denied}${paren(by(c.cards.denied_by))} · 時間切れ ${c.cards.expired} · 取り消し ${c.cards.cancelled} · 待ち ${c.cards.pending}`,
    `PIN の違い ${c.pin.wrong}（閉じた ${c.pin.locked}）`,
    `右腕: 続きの送り ${c.hand.follow_sends} · 上限に当たった ${c.hand.limits} · 捨てた報告 ${c.hand.reports_dropped}`,
  ];
}

// ---- 台帳 ----

type Row = { date: string; from_at: number; to_at: number; body: string; created_at: number; posted_at: number | null };
const rowOf = (r: Row): DailyReport => ({ date: r.date, from_at: r.from_at, to_at: r.to_at, counts: JSON.parse(r.body) as DailyCounts, created_at: r.created_at, posted_at: r.posted_at });

export function storedReport(ctx: Ctx, date: string): DailyReport | null {
  const r = ctx.db.prepare("SELECT date, from_at, to_at, body, created_at, posted_at FROM daily_reports WHERE server_id = ? AND date = ?").get(ctx.serverId, date) as Row | undefined;
  return r ? rowOf(r) : null;
}

export function latestReport(ctx: Ctx): DailyReport | null {
  const r = ctx.db.prepare("SELECT date, from_at, to_at, body, created_at, posted_at FROM daily_reports WHERE server_id = ? ORDER BY date DESC LIMIT 1").get(ctx.serverId) as Row | undefined;
  return r ? rowOf(r) : null;
}

// 今までに来た最後の日の記録が無ければ作る（在れば何もしない = 2 回作らない）。作ったら true。
// ついでに /san の interaction の 1 回限りの表（discord_commands）から COMMANDS_KEEP_MS より古い行を消す（interaction の token は 15 分で切れる）
export function ensureReport(ctx: Ctx, env: RuleEnv, timezone: string | null): boolean {
  const now = ctx.clock.now();
  const date = dueDay(now, timezone);
  return ctx.tx(() => {
    ctx.db.prepare("DELETE FROM discord_commands WHERE server_id = ? AND at < ?").run(ctx.serverId, now - COMMANDS_KEEP_MS);
    if (storedReport(ctx, date)) return false;
    const w = windowOf(date, timezone);
    // 台帳を作る前に終わった窓の記録は作らない（入れた直後に「動きなし」を出さない。最初の記録は入れた後の最初の時刻）
    const born = (ctx.db.prepare("SELECT created_at FROM servers WHERE id = ?").get(ctx.serverId) as { created_at: number } | undefined)?.created_at ?? 0;
    if (w.to <= born) return false;
    const counts = dailyCounts(ctx, env, w.from, w.to);
    ctx.db.prepare("INSERT INTO daily_reports (server_id, date, from_at, to_at, body, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ctx.serverId, date, w.from, w.to, JSON.stringify(counts), now);
    return true;
  });
}

// 口が #右腕 に出す前に印を付ける（先に印 = 2 回出さない側。出せなかった時は san report で見る）。印を付けられたら true
export function claimReport(ctx: Ctx, date: string): boolean {
  return ctx.db.prepare("UPDATE daily_reports SET posted_at = ? WHERE server_id = ? AND date = ? AND posted_at IS NULL").run(ctx.clock.now(), ctx.serverId, date).changes === 1;
}

// 決まった時刻ごとに記録を作る（Server の起動で 1 回確かめ、次の時刻に合わせて待つ）
export class DailyReports {
  readonly #ctx: Ctx;
  readonly #env: RuleEnv;
  readonly #tz: string | null;
  #cancel: (() => void) | null = null;
  #closed = false;

  constructor(o: { ctx: Ctx; env: RuleEnv; timezone: string | null }) {
    this.#ctx = o.ctx;
    this.#env = o.env;
    this.#tz = o.timezone;
  }

  start(): void {
    this.#tick();
  }

  close(): void {
    this.#closed = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  #tick(): void {
    if (this.#closed) return;
    try {
      ensureReport(this.#ctx, this.#env, this.#tz);
    } catch (e) {
      console.error(`daily: 毎朝の記録を作れない: ${e instanceof Error ? e.message : String(e)}`);
    }
    const now = this.#ctx.clock.now();
    const next = localAt(addDays(dueDay(now, this.#tz), 1), DAILY_HOUR, this.#tz);
    this.#cancel = this.#ctx.clock.setTimeout(() => this.#tick(), Math.max(1_000, next - now + 1_000));
  }
}
