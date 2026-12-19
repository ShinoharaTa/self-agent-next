// 進み具合（docs/design/discord.md §1.1・§1.3・§4・§5・§3.2 の secret の出口の伏せ。D6）。
// Server の出来事は SSE（A19。via=discord で読める）で受け、要る中身は読む API（A3・A11）で引く。口は書く API を使わない。
// セッションが始まったら、プロジェクトの channel に Bot がスレッドを作り、以後は webhook が thread_id で足す（編集しない・足すだけ）。
// - 流す物: 開始（頼んだ人・原文）／道具と system の行（分類器が止めた・MCP 無し・許した / 断った・誤り・中断・枠待ち）を BATCH_MS ごとに
//   1 通（BATCH_LINES 行まで・「ほか N 件」）／承認待ちの 1 行／終わり（要約 + 機械の控え。秘密を読んだターンは §3.2 の 1 行を頭に）
// - 流さない物: 返事の途中の文（assistant の行）・道具の出力・ファイルの中身
// - 出す文は全部、出口の関数（src/outlet）を通す。秘密を読んだかもしれないターンは厳しい設定。allowed_mentions は空・鳴らさない
// - 落ちても進む: Discord が落ちている・429・5xx は待って送り直す（POST_TRIES 回まで）。webhook が消えた（10015）・channel やスレッドが
//   消えた（10003）は口の DB から忘れて作り直す。送れない物は OUTBOX_MAX 件まで溜め、超えたら古い物から捨てる。Server は口を待たない
// - どこまで出したか: 出し終えた（か捨てた）行の seq を口の DB に覚え、上がり直したら Last-Event-ID で続きから。STALE_MS より古い行は出さない
// - 旗: 送る前に毎回 A3 を見て、Server で無効（discord_off）なら何も出さずに止まる
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, Unreachable, type Frame } from "../cli/client.ts";
import { digestStats, type Digest } from "../core/digest.ts";
import { outlet } from "../outlet/outlet.ts";
import { Places, type PlacesRest } from "./places.ts";
import { DiscordHttpError, type Rest } from "./rest.ts";
import type { PortStore } from "./store.ts";
import { ErrorCode, MessageFlag, type Snowflake } from "./types.ts";

export const BATCH_MS = 30_000;         // 道具の要約をまとめる間隔（§1.1）
export const BATCH_LINES = 15;          // 1 通の行の上限（§4）。超えた分は「ほか N 件」
export const LINE_MAX = 200;            // 1 行の字数の上限（道具の要約・system の行）
export const ORIGINAL_MAX = 1500;       // 開始の行の原文の字数の上限（1 通に収める）
export const OUTBOX_MAX = 200;          // 送れずに溜める投稿の上限。超えたら古い物から捨てる
export const POST_TRIES = 5;            // 1 通を送る試しの上限。超えたら捨てる
export const RETRY_BASE_MS = 2_000;     // 送り直しの待ち（倍々・上限 RETRY_MAX_MS）
export const RETRY_MAX_MS = 60_000;
export const STALE_MS = 10 * 60_000;    // 上がり直した時、これより古い出来事は出さない
export const CATCHUP_DELAY_MS = 500;   // 繋いでから、開いているターンを訊き直すまで（出し直しの行を先に受ける）
export const SSE_RETRY_BASE_MS = 1_000;
export const SSE_RETRY_MAX_MS = 30_000;
// 許した承認の代表の型がこれなら、そのターンを厳しい設定にする（secret の読み出しは kinds に secret が在る物。代表の型は
// remote_destroy・self・secret を先にするので、secret が在ればこのどれか。伏せる側に倒す）
export const STRICT_RULES = new Set(["secret", "self", "remote_destroy"]);
const LIVE = new Set(["queued", "running", "waiting_approval"]);

export type ServerApi = {
  call<T = any>(method: string, path: string, body?: Record<string, unknown>): Promise<T>;
  events(lastEventId: string | undefined, onFrame: (f: Frame) => void, signal?: AbortSignal): Promise<void>;
};
export type ProgressRest = PlacesRest & Pick<Rest, "executeWebhook">;

export type ProgressOptions = {
  server: ServerApi;
  rest: ProgressRest;
  store: PortStore;
  guildId: Snowflake;
  botId: Snowflake;
  ownerId: Snowflake;
  token: string;                         // 出口で必ず伏せる（Bot のトークン）
  log: (line: string) => void;
  onDisabled: () => void;                // Server で無効と分かった
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  batchMs?: number;
  retryBaseMs?: number;
  sseRetryBaseMs?: number;
};

type SessionView = { id: string; title: string; project: { id: string; name: string }; server: { id: string; name: string } };
type TurnView = { id: string; status: string; error_kind: string | null; digest: Digest | null; origin?: string; via?: string };
type LineData = { session_id: string; seq: number; turn_id: string | null; kind: string; body: any; created_at: number };

type Job = {
  sessionId: string;
  seqs: number[];                        // 出し終えたら済みにする行
  key?: string;                          // 行に結び付かない投稿の印（posted）
  build: (s: SessionView, turn: TurnView | null) => string | null;   // 出す文（出口の前）。null は出さない
  strict: () => boolean;
  turnId?: string;                       // 開始の投稿: 今のターンを口の DB に書く
  tries: number;
};

type Live = { turnId: string | null; strict: boolean; lines: string[]; seqs: number[]; timer: ReturnType<typeof setTimeout> | null };

class Disabled extends Error {}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return [...one].length > n ? [...one].slice(0, n - 1).join("") + "…" : one;
}

// 頼んだ人（§1.3。Server が付けた入口と出どころから機械的に）
export function requester(turn: { origin?: string; via?: string } | null): string {
  if (turn?.origin === "retry") return "Server（利用枠が解けたのでやり直し）";
  switch (turn?.via) {
    case "cli": return "オーナー（CLI）";
    case "discord": return "オーナー（Discord）";
    case "hand": return "オーナー（右腕 経由）";
    case "web": return "オーナー（Web）";
    default: return "不明";
  }
}

// 原文。右腕の送りは Server が添えた [原文 印] の囲いの中の「> 」の行だけ（m1-core §4.4）。ほかは本文のまま
export function originalText(text: string, via: string | undefined): string {
  if (via === "hand") {
    const m = /^\[原文 ([0-9a-f]{8})\]\n([\s\S]*?)\n?\[\/原文 \1\]$/m.exec(text);
    if (m) return m[2]!.split("\n").map((l) => l.replace(/^> ?/, "")).join("\n");
  }
  return text;
}

function startText(text: string, turn: TurnView | null): string {
  const original = [...originalText(text, turn?.via)].slice(0, ORIGINAL_MAX).join("");
  return `開始 · 頼んだ人: ${requester(turn)} · 原文:「${original}」`;
}

function toolLine(b: { name?: unknown; summary?: unknown; ok?: unknown }): string {
  const name = typeof b.name === "string" ? b.name : "道具";
  const summary = typeof b.summary === "string" ? b.summary : "";
  return clip(`${name}${summary ? ` ${summary}` : ""}${b.ok === false ? "（失敗）" : ""}`, LINE_MAX);
}

// 終わりの 1 通（§1.1 の「基盤の返事」・§3.2 の (1)）
export function endText(d: Digest): string {
  const head = d.secret.length > 0 ? `秘密の置き場を読んだ: ${d.secret.join("・")}\n` : "";
  return `${head}${d.text}\n${digestStats(d)}`;
}

export class Progress {
  readonly #o: ProgressOptions;
  readonly #places: Places;
  readonly #now: () => number;
  readonly #ac = new AbortController();
  readonly #live = new Map<string, Live>();
  readonly #queue: Job[] = [];
  readonly #pending = new Set<number>();   // 受けて、まだ出し終えていない行の seq
  #serverId: string | null = null;
  #maxSeq = 0;                             // 受けた行の最大
  #cursor: number | null = null;           // 出し終えた所（この seq 以下は全部済み）
  #pumping = false;
  #stopped = false;
  #wake: (() => void) | null = null;

  constructor(o: ProgressOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#places = new Places({ rest: o.rest, store: o.store, guildId: o.guildId, botId: o.botId, ownerId: o.ownerId, log: o.log });
  }

  get places(): Places {
    return this.#places;
  }

  // 置き場（category と #右腕）を確かめてから、SSE を読み続ける。止めるまで返らない
  async run(): Promise<void> {
    for (let n = 0; !this.#stopped; n++) {
      try {
        await this.#flag();
        await this.#places.ensureHome();
        break;
      } catch (e) {
        if (e instanceof Disabled) return this.#disable();
        this.#o.log(`Discord の口: 置き場を確かめられない（${this.#why(e)}）。待って試し直す`);
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(n, 10)))) return;
      }
    }
    for (let n = 0; !this.#stopped; ) {
      const last = this.#cursor ?? this.#lastCursor();
      let opened = false;
      try {
        await this.#o.server.events(last === null ? undefined : String(last), (f) => {
          opened = true;
          this.#onFrame(f);
        }, this.#ac.signal);
      } catch (e) {
        if (e instanceof ApiError && e.code === "discord_off") return this.#disable();
        if (!(e instanceof ApiError || e instanceof Unreachable)) throw e;
      }
      if (this.#stopped) return;
      n = opened ? 0 : n + 1;
      const base = this.#o.sseRetryBaseMs ?? SSE_RETRY_BASE_MS;
      if (!await this.#sleep(Math.min(SSE_RETRY_MAX_MS, base * 2 ** Math.min(n, 10)))) return;
    }
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    for (const l of this.#live.values()) if (l.timer) clearTimeout(l.timer);
    this.#queue.length = 0;
    this.#ac.abort();
    this.#wake?.();
  }

  #disable(): void {
    if (this.#stopped) return;
    this.#o.log("Discord の口: Server で無効（discord_off）。進み具合を出さずに止まる");
    this.stop();
    this.#o.onDisabled();
  }

  async #sleep(ms: number): Promise<boolean> {
    if (this.#stopped) return false;
    try {
      await (this.#o.sleep ? this.#o.sleep(ms, this.#ac.signal) : delay(ms, undefined, { signal: this.#ac.signal }));
    } catch {
      return false;
    }
    return !this.#stopped;
  }

  #why(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  #lastCursor(): number | null {
    const r = this.#o.store.db.prepare("SELECT server_id, seq FROM cursor ORDER BY at DESC LIMIT 1").get() as { server_id: string; seq: number } | undefined;
    return r?.seq ?? null;
  }

  // ---- 出来事を受ける（同期。Discord を待たない） ----

  #onFrame(f: Frame): void {
    if (this.#stopped) return;
    const d = f.data as any;
    switch (f.event) {
      case "hello": {
        if (this.#serverId === null) this.#o.log("Discord の口: Server の出来事を読み始めた");
        this.#serverId = String(d?.server_id ?? "");
        const lineSeq = typeof d?.line_seq === "number" ? d.line_seq : 0;
        const stored = this.#o.store.cursor(this.#serverId);
        // 初めての Server・台帳が戻った（覚えより小さい）時は、今より前を出さない
        this.#setCursor(stored === null || stored > lineSeq ? lineSeq : stored);
        this.#maxSeq = Math.max(this.#maxSeq, this.#cursor!);
        void this.#catchUp();
        return;
      }
      case "reset": {
        // 出し直しが上限を超えた: 溜まった行は出さない（古すぎる）
        this.#pending.clear();
        this.#setCursor(Math.max(this.#cursor ?? 0, this.#maxSeq));
        return;
      }
      case "line": return this.#onLine(d as LineData);
      case "approval": return this.#onApproval(d);
      case "session": return this.#onSession(d);
      default: return;
    }
  }

  #liveOf(sessionId: string): Live {
    let l = this.#live.get(sessionId);
    if (!l) {
      const row = this.#o.store.thread(sessionId);
      l = { turnId: row?.turnId ?? null, strict: row?.strict ?? false, lines: [], seqs: [], timer: null };
      this.#live.set(sessionId, l);
    }
    return l;
  }

  #onLine(l: LineData): void {
    if (typeof l?.seq !== "number" || typeof l.session_id !== "string") return;
    if ((this.#cursor !== null && l.seq <= this.#cursor) || this.#pending.has(l.seq)) return;   // 出し終えた・受けた
    this.#pending.add(l.seq);
    this.#maxSeq = Math.max(this.#maxSeq, l.seq);
    if (typeof l.created_at === "number" && l.created_at < this.#now() - STALE_MS) return this.#done([l.seq]);   // 古すぎる
    const live = this.#liveOf(l.session_id);
    const text = typeof l.body?.text === "string" ? l.body.text : "";
    switch (l.kind) {
      case "user": {
        this.#flush(l.session_id);
        live.turnId = l.turn_id;
        live.strict = false;
        const turnId = l.turn_id;
        this.#enqueue({
          sessionId: l.session_id, seqs: [l.seq], tries: 0, strict: () => false,
          ...(turnId === null ? {} : { turnId }),
          build: (_s, turn) => startText(text, turn && turn.id === turnId ? turn : null),
        });
        return;
      }
      case "tool":
        return this.#add(l.session_id, toolLine(l.body ?? {}), l.seq);
      case "system":
        return this.#add(l.session_id, clip(text, LINE_MAX), l.seq);
      default:
        return this.#done([l.seq]);   // 返事の途中の文は流さない
    }
  }

  #add(sessionId: string, line: string, seq: number): void {
    const live = this.#liveOf(sessionId);
    live.lines.push(line);
    live.seqs.push(seq);
    if (live.timer === null) live.timer = setTimeout(() => this.#flush(sessionId), this.#o.batchMs ?? BATCH_MS);
  }

  // 溜めた行を 1 通にする（BATCH_LINES 行まで・「ほか N 件」）
  #flush(sessionId: string): void {
    const live = this.#live.get(sessionId);
    if (!live) return;
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    if (live.lines.length === 0) return;
    const lines = live.lines.splice(0);
    const seqs = live.seqs.splice(0);
    const shown = lines.slice(0, BATCH_LINES);
    const rest = lines.length - shown.length;
    const body = shown.join("\n") + (rest > 0 ? `\nほか ${rest} 件` : "");
    this.#enqueue({ sessionId, seqs, tries: 0, strict: () => live.strict, build: () => body });
  }

  #onApproval(a: any): void {
    if (typeof a?.session_id !== "string" || typeof a.id !== "string") return;
    const live = this.#liveOf(a.session_id);
    if (a.status === "pending") {
      this.#flush(a.session_id);
      const what = a.kind === "question" ? "質問待ち" : "承認待ち";
      const tool = typeof a.tool === "string" && a.kind !== "question" ? `（${clip(a.tool, 60)}）` : "";
      this.#enqueue({ sessionId: a.session_id, seqs: [], key: `wait:${a.id}`, tries: 0, strict: () => live.strict, build: () => `${what}${tool} → #右腕 のカード` });
    } else if (a.status === "allowed" && STRICT_RULES.has(a.rule)) {
      live.strict = true;
      const row = this.#o.store.thread(a.session_id);
      if (row) this.#o.store.setTurn(a.session_id, live.turnId, true);
    }
  }

  #onSession(s: any): void {
    if (typeof s?.id !== "string" || typeof s.status !== "string" || LIVE.has(s.status)) return;
    const live = this.#live.get(s.id);
    if (!live || live.turnId === null) return;
    this.#flush(s.id);
    if (s.status === "idle") this.#enqueueEnd(s.id, live.turnId, live);
    live.turnId = null;
  }

  #enqueueEnd(sessionId: string, turnId: string, live: Live): void {
    const key = `end:${turnId}`;
    if (this.#o.store.posted(key) || this.#queue.some((j) => j.key === key)) return;
    let secret = false;
    this.#enqueue({
      sessionId, seqs: [], key, tries: 0, strict: () => live.strict || secret,
      build: (_s, turn) => {
        if (!turn || turn.id !== turnId || turn.status !== "done" || !turn.digest) return null;
        secret = turn.digest.secret.length > 0;
        return endText(turn.digest);
      },
    });
  }

  // 繋いだ（繋ぎ直した）時: 出し直しの行を受け終えた頃に、開いているターンと、口の DB の終わりを出していないターンを Server に訊き、
  // 終わっていれば溜めた行を出して終わりを出す（SSE は状態を出し直さないため）。STALE_MS より古いターンは見ない
  async #catchUp(): Promise<void> {
    if (!await this.#sleep(CATCHUP_DELAY_MS)) return;
    const ids = new Set<string>();
    for (const [id, l] of this.#live) if (l.turnId !== null) ids.add(id);
    for (const row of this.#o.store.threads()) {
      if (row.turnId !== null && row.updatedAt >= this.#now() - STALE_MS && !this.#o.store.posted(`end:${row.turnId}`)) ids.add(row.sessionId);
    }
    for (const id of ids) {
      if (this.#stopped) return;
      const live = this.#liveOf(id);
      if (live.turnId === null) continue;
      try {
        const r = await this.#o.server.call<{ session: { id: string; status: string }; turn?: TurnView }>("GET", `/api/sessions/${encodeURIComponent(id)}`);
        if (r.turn?.id === live.turnId) this.#onSession(r.session);
      } catch (e) {
        if (e instanceof ApiError && e.code === "discord_off") return this.#disable();
        // 引けなければ出さない（古い物は出さない側）
      }
    }
  }

  // ---- 送る（1 本の列で順に） ----

  #enqueue(job: Job): void {
    if (this.#stopped) return;
    this.#queue.push(job);
    while (this.#queue.length > OUTBOX_MAX) {
      const dropped = this.#queue.shift()!;
      this.#o.log("Discord の口: 送れない投稿が溜まりすぎた。古い物を 1 通捨てた");
      this.#settle(dropped);
    }
    void this.#pump();
  }

  // 出し終えた（か捨てた）
  #settle(job: Job): void {
    if (job.key) this.#o.store.markPosted(job.key);
    this.#done(job.seqs);
  }

  #done(seqs: number[]): void {
    for (const s of seqs) this.#pending.delete(s);
    const next = this.#pending.size === 0 ? this.#maxSeq : Math.min(...this.#pending) - 1;
    if (this.#cursor === null || next > this.#cursor) this.#setCursor(next);
  }

  #setCursor(seq: number): void {
    this.#cursor = seq;
    if (this.#serverId !== null && this.#serverId !== "") this.#o.store.setCursor(this.#serverId, seq);
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (!this.#stopped && this.#queue.length > 0) {
        const job = this.#queue[0]!;
        const r = await this.#send(job);
        if (this.#stopped) return;
        if (r === "retry") {
          job.tries += 1;
          if (job.tries >= POST_TRIES) {
            this.#o.log(`Discord の口: ${POST_TRIES} 回送れなかったので 1 通捨てた`);
          } else {
            const ms = Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** (job.tries - 1));
            if (!await this.#sleep(ms)) return;
            continue;
          }
        }
        if (this.#queue[0] === job) this.#queue.shift();
        this.#settle(job);
      }
    } finally {
      this.#pumping = false;
    }
  }

  // 1 通。done = 出した・出さないと決めた、retry = 待って送り直す、drop = 捨てる（送り直しても同じ）
  async #send(job: Job): Promise<"done" | "retry" | "drop"> {
    if (job.key && this.#o.store.posted(job.key)) return "done";
    const { store, rest, server } = this.#o;
    let stage: "server" | "channel" | "hook" | "thread" | "post" = "server";
    let channel: Snowflake | null = null;
    try {
      await this.#flag();
      const r = await server.call<{ session: SessionView; turn?: TurnView }>("GET", `/api/sessions/${encodeURIComponent(job.sessionId)}`);
      const content = job.build(r.session, r.turn ?? null);
      if (content === null) return "done";
      stage = "channel";
      channel = await this.#places.ensureProject(r.session.project);
      stage = "hook";
      const hook = await this.#places.ensureHook(channel);
      stage = "thread";
      const th = await this.#places.ensureThread(channel, r.session);
      const live = this.#live.get(job.sessionId);
      if (job.turnId !== undefined) store.setTurn(job.sessionId, job.turnId, live?.turnId === job.turnId && live.strict);
      else if (th.created) store.setTurn(job.sessionId, live?.turnId ?? null, live?.strict ?? false);
      const text = (th.created ? `Server: ${r.session.server.name} · プロジェクト: ${r.session.project.name}\n` : "") + content;
      const out = outlet(text, { strict: job.strict(), secrets: [this.#o.token] });
      const username = outlet(clip(`Claude · ${r.session.server.name}`, 80), { max: 80 });
      stage = "post";
      await rest.executeWebhook(hook.webhookId, hook.token, {
        content: out.text,
        username: username.masked > 0 ? "Claude" : username.text,
        allowed_mentions: { parse: [] },
        flags: MessageFlag.SuppressNotifications,
      }, { threadId: th.threadId, wait: true });
      return "done";
    } catch (e) {
      if (e instanceof Disabled) {
        this.#disable();
        return "drop";
      }
      if (e instanceof ApiError) {
        if (e.code === "discord_off") {
          this.#disable();
          return "drop";
        }
        if (e.status === 404) return "drop";   // セッションが無い
        return "retry";
      }
      if (e instanceof Unreachable) return "retry";
      if (e instanceof DiscordHttpError) {
        if (e.code === ErrorCode.UnknownWebhook && channel !== null) {
          this.#o.log("Discord の口: webhook が消えていた。作り直す");
          store.forgetHook(channel);
          return "retry";
        }
        if (e.code === ErrorCode.UnknownChannel) {
          if (stage === "post" || stage === "thread") {
            // スレッドが消えた（post）か、channel が消えた（thread を作れない）
            if (stage === "post") store.forgetThread(job.sessionId);
            else if (channel !== null) store.forgetChannel(channel);
          } else if (channel !== null) {
            store.forgetChannel(channel);
          }
          this.#o.log("Discord の口: channel かスレッドが消えていた。作り直す");
          return "retry";
        }
        if (e.status === 0 || e.status === 429 || e.status >= 500) {
          this.#o.log(`Discord の口: 送れない（${e.message}）。待って送り直す`);
          return "retry";
        }
        this.#o.log(`Discord の口: 送れない（${e.message}）。この 1 通は捨てる`);
        return "drop";
      }
      this.#o.log(`Discord の口: 送れない（${this.#why(e)}）。この 1 通は捨てる`);
      return "drop";
    }
  }

  // Server で有効か（送る前に毎回）。無効なら Disabled を投げる
  async #flag(): Promise<void> {
    try {
      const s = await this.#o.server.call<{ discord?: { enabled?: unknown } }>("GET", "/api/status");
      if (s.discord?.enabled !== true) throw new Disabled();
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") throw new Disabled();
      throw e;
    }
  }
}
