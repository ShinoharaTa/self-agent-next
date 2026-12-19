// 進み具合（docs/design/discord.md §1.1・§1.3・§4・§5・§3.2 の secret の出口の伏せ。D6）。
// Server の出来事は SSE（A19。via=discord で読める）で受け、要る中身は読む API（A3・A11）で引く。口は書く API を使わない。
// セッションが始まったら、プロジェクトの channel に Bot がスレッドを作り、以後は webhook が thread_id で足す（編集しない・足すだけ）。
// - 流す物: 開始（頼んだ人・原文）／道具と system の行（分類器が止めた・MCP 無し・許した / 断った・誤り・中断・枠待ち）を BATCH_MS ごとに
//   1 通（BATCH_LINES 行まで・「ほか N 件」）／承認待ちの 1 行と決まった 1 行（D7）／終わり（要約 + 機械の控え。秘密を読んだターンは §3.2 の 1 行を頭に）
// - 流さない物: 返事の途中の文（assistant の行）・道具の出力・ファイルの中身。道具の行は道具の名前と、Bash は命令の頭（here-doc の中身は
//   出さない）・Read / Write / Edit はパス・WebFetch は URL の origin と道だけ（toolLine）。ホームのパスは ~ に
// - 出す文は全部、出口の関数（src/outlet）を通す。厳しい設定か・頼んだ人は、投稿のターンの覚えで引く（送る時の今のターンでなく）。
//   allowed_mentions は空・鳴らさない・URL の先読みをしない
// - 落ちても進む: Discord が落ちている・429・5xx は待って送り直す。途中の行は POST_TRIES 回まで、終わりと誤りの知らせは HOLD_MS まで持つ。
//   捨てた数は、戻った時に 1 通だけ知らせる。webhook の実行には nonce を付けて重なりを減らす。webhook が消えた（10015）・channel や
//   スレッドが消えた（10003）は口の DB から忘れて作り直す。溜めるのは OUTBOX_MAX 通まで。Server は口を待たない
// - 置き場が @everyone に見える（Unsafe）と分かったら、出さずに止まる（起動・使い始め・CHECK_EVERY_MS ごとに確かめる）
// - どこまで出したか: 出し終えた（か捨てた）行の seq を口の DB に覚え、上がり直したら Last-Event-ID で続きから。STALE_MS より古い行は出さない
// - 旗: 送る前に毎回 A3 を見て、Server で無効（discord_off）なら何も出さずに止まる
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, Unreachable, type Frame } from "../cli/client.ts";
import { digestStats, type Digest } from "../core/digest.ts";
import { outlet, outletLine } from "../outlet/outlet.ts";
import { decisionWords } from "./cards.ts";
import { CategoryFull, CHECK_EVERY_MS, Places, Unsafe, type PlacesRest } from "./places.ts";
import { DiscordHttpError, type Rest } from "./rest.ts";
import type { PortStore } from "./store.ts";
import { ErrorCode, MessageFlag, type Snowflake } from "./types.ts";

export const BATCH_MS = 30_000;         // 道具の要約をまとめる間隔（§1.1）
export const BATCH_LINES = 15;          // 1 通の行の上限（§4）。超えた分は「ほか N 件」
export const LINE_MAX = 200;            // 1 行の字数の上限（system の行）
export const COMMAND_MAX = 120;         // Bash の命令の頭の字数
export const ORIGINAL_MAX = 1500;       // 開始の行の原文の字数の上限（1 通に収める）
export const OUTBOX_MAX = 200;          // 送れずに溜める投稿の上限。超えたら古い物から捨てる
export const POST_TRIES = 5;            // 途中の行の 1 通を送る試しの上限。超えたら捨てる
export const HOLD_MS = 10 * 60_000;     // 終わりと誤りの知らせを送り直し続ける長さ
export const RETRY_BASE_MS = 2_000;     // 送り直しの待ち（倍々・上限 RETRY_MAX_MS）
export const RETRY_MAX_MS = 60_000;
export const STALE_MS = 10 * 60_000;    // 上がり直した時、これより古い出来事は出さない
export const CATCHUP_DELAY_MS = 500;   // 繋いでから、開いているターンを訊き直すまで（出し直しの行を先に受ける）
export const SSE_RETRY_BASE_MS = 1_000;
export const SSE_RETRY_MAX_MS = 30_000;
// 許した承認の kinds（当たった型の全部。A17 の kinds）に secret が在れば、その承認のターン（turn_id）を厳しい設定にする（§3.2）。
// kinds の無い古い行は代表の型で見る（代表の型は remote_destroy・self・secret を先にするので、secret が在ればこのどれか。伏せる側に倒す）
export const STRICT_RULES = new Set(["secret", "self", "remote_destroy"]);
export function strictApproval(a: { rule?: unknown; kinds?: unknown }): boolean {
  if (Array.isArray(a.kinds)) return a.kinds.includes("secret");
  return typeof a.rule === "string" && STRICT_RULES.has(a.rule);
}
const LIVE = new Set(["queued", "running", "waiting_approval"]);
// 誤り・中断・止めた・枠待ちの system の行（HOLD_MS まで持つ知らせ）
const ALERT = /^(失敗（|Server の再起動で中断|止めました|利用枠の上限)/;
const PATH_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"]);

export type ServerApi = {
  call<T = any>(method: string, path: string, body?: Record<string, unknown>): Promise<T>;
  events(lastEventId: string | undefined, onFrame: (f: Frame) => void, signal?: AbortSignal): Promise<void>;
};
export type ProgressRest = PlacesRest & Pick<Rest, "executeWebhook" | "createMessage">;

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
  onUnsafe?: (why: string) => void;      // 置き場が非公開でないと分かった（出さずに止まった）
  onApproval?: (a: unknown) => void;     // 承認の出来事（カードへ。D7）
  onHello?: () => void;                  // Server の出来事を読み始めた・読み直した（カードの確かめ直し。D7）
  onNotice?: (n: unknown) => void;       // 知らせの出来事（PIN の知らせを #右腕 へ。D8）
  home?: string;                         // ~ に直すホーム
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  batchMs?: number;
  retryBaseMs?: number;
  sseRetryBaseMs?: number;
  checkEveryMs?: number;
};

type SessionView = { id: string; title: string; project: { id: string; name: string }; server: { id: string; name: string } };
type TurnView = { id: string; status: string; error_kind: string | null; digest: Digest | null; origin?: string; via?: string };
type LineData = { session_id: string; seq: number; turn_id: string | null; kind: string; body: any; created_at: number };

type Job = {
  sessionId: string;
  turnId: string | null;                 // この投稿のターン（厳しい設定・頼んだ人はこのターンの覚えで引く）
  seqs: number[];                        // 出し終えたら済みにする行
  key?: string;                          // 行に結び付かない投稿の印（posted）
  build: (s: SessionView, turn: TurnView | null) => string | null;   // 出す文（出口の前）。null は出さない
  hold: boolean;                         // 終わり・誤りの知らせ（HOLD_MS まで持つ）
  start: boolean;                        // 開始の投稿（今のターンを口の DB に書く）
  nonce: string;                         // 送り直しで重ならないように（webhook の実行）
  firstAt: number;
  tries: number;
};

type Live = { turnId: string | null; strictNext: boolean; batchTurn: string | null; lines: string[]; seqs: number[]; hold: boolean; timer: ReturnType<typeof setTimeout> | null };
type TurnMemo = { strict: boolean; via?: string; origin?: string };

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

// ホームのパスを ~ に（利用者の名前を出さない）
export function tildeHome(s: string, home: string = homedir()): string {
  let out = home && home !== "/" ? s.split(home).join("~") : s;
  out = out.replace(/\/home\/[^/\s"'`]+/g, "~").replace(/\/Users\/[^/\s"'`]+/g, "~");
  return out;
}

// 道具の 1 行（§4「道具の出力・ファイルの中身は流さない」）。道具の名前 + Bash は命令の頭・Read / Write / Edit はパス・WebFetch は
// URL の origin と道。ほか（MCP・Grep など）は名前だけ。要約は Server が空白を詰めた 1 行なので、here-doc の印より後ろは落とす
export function toolLine(b: { name?: unknown; summary?: unknown; ok?: unknown }, home?: string): string {
  const name = typeof b.name === "string" && b.name !== "" ? b.name : "道具";
  const summary = typeof b.summary === "string" ? b.summary.split(/\r?\n/)[0]!.trim() : "";
  let detail = "";
  if (name === "Bash") {
    // here-string（<<< の後ろ）・here-doc（印より後ろ）・echo / printf の引数を > >> | tee で書く形の中身は落とす
    let cmd = summary;
    const herestr = cmd.indexOf("<<<");
    if (herestr >= 0) cmd = cmd.slice(0, herestr + 3) + " …";
    else {
      const here = /<<-?\s*(['"]?)[A-Za-z_]\w*\1/.exec(cmd);
      if (here) cmd = cmd.slice(0, here.index + here[0].length) + " …";
    }
    cmd = cmd.replace(/\b(echo|printf)\s+(?:(?!\s(?:>>?|\|)).)+?(\s*(?:>>?|\|\s*tee(?:\s+-a)?)\s+\S+)/g, "$1 …$2");
    detail = clip(cmd, COMMAND_MAX);
  } else if (PATH_TOOLS.has(name)) {
    detail = clip(summary, LINE_MAX);
  } else if (name === "WebFetch") {
    try {
      const u = new URL(summary);
      detail = `${u.origin}${u.pathname}`;
    } catch {
      detail = "";
    }
  }
  return clip(tildeHome(`${name}${detail ? ` ${detail}` : ""}${b.ok === false ? "（失敗）" : ""}`, home), LINE_MAX + 40);
}

// system の行（誤りの文など）: 1 行目だけ・ホームは ~
// 分類器の断りの行（Server の形「分類器が止めた: <道具>: <入力の要約>（理由: …）」）は、入力の要約を道具の行と同じに絞る。
// 形から道具の名前と入力を取り出せなければ、道具の名前だけ（それも無理なら頭だけ）
const DENIED = "分類器が止めた";
function systemLine(text: string, home?: string): string {
  const first = text.split(/\r?\n/)[0]!;
  if (first.startsWith(DENIED)) {
    const m = /^分類器が止めた: ([\w.-]+)(?:: (.*?))?(?:（理由: (.*)）)?$/.exec(first);
    if (!m) {
      const name = /^分類器が止めた: ([\w.-]+)/.exec(first)?.[1];
      return name ? `${DENIED}: ${name}` : DENIED;
    }
    const why = m[3] ? `（理由: ${clip(m[3], 100)}）` : "";
    return clip(tildeHome(`${DENIED}: ${toolLine({ name: m[1], summary: m[2] ?? "" }, home)}${why}`, home), LINE_MAX);
  }
  return clip(tildeHome(first, home), LINE_MAX);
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
  readonly #turns = new Map<string, TurnMemo>();   // ターンの覚え（厳しい設定・頼んだ人）
  readonly #queue: Job[] = [];
  readonly #pending = new Set<number>();   // 受けて、まだ出し終えていない行の seq
  #serverId: string | null = null;
  #maxSeq = 0;                             // 受けた行の最大
  #cursor: number | null = null;           // 出し終えた所（この seq 以下は全部済み）
  #pumping = false;
  #stopped = false;
  #lost = 0;                               // Discord に送れずに捨てた数（戻った時に 1 通だけ知らせる）
  #checkTimer: ReturnType<typeof setInterval> | null = null;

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
        if (e instanceof Unsafe) return this.#unsafe(e);
        this.#o.log(`Discord の口: 置き場を確かめられない（${this.#why(e)}）。待って試し直す`);
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(n, 10)))) return;
      }
    }
    if (this.#stopped) return;
    this.#checkTimer = setInterval(() => void this.#recheck(), this.#o.checkEveryMs ?? CHECK_EVERY_MS);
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
    if (this.#checkTimer) clearInterval(this.#checkTimer);
    this.#queue.length = 0;
    this.#ac.abort();
  }

  #disable(): void {
    if (this.#stopped) return;
    this.#o.log("Discord の口: Server で無効（discord_off）。進み具合を出さずに止まる");
    this.stop();
    this.#o.onDisabled();
  }

  // 置き場が非公開でない: 出さずに止まる。ログに 1 行。止まったのがプロジェクトの channel なら #右腕 に 1 通（鳴らす）。
  // category か #右腕 自身が公開なら、#右腕 には出さない
  #unsafe(e: Unsafe): void {
    if (this.#stopped) return;
    this.#o.log(`Discord の口: ${e.message}`);
    this.stop();
    this.#o.onUnsafe?.(e.message);
    const hand = this.#places.hand;
    if (e.home || hand === null || !this.#places.inGuild(hand)) return;
    void this.#o.rest.createMessage(hand, {
      content: `<@${this.#o.ownerId}> ${outlet(`${e.message}。権限を直して口を上げ直してください（それまでカードも出ない。CLI で答える）`).text}`,
      allowed_mentions: { parse: [], users: [this.#o.ownerId] },
      flags: MessageFlag.SuppressEmbeds,
    }).catch(() => undefined);
  }

  // スレッドに 1 行（カードを出せなかった時など。key で重ねない）
  note(sessionId: string, turnId: string | null, key: string, text: string): void {
    this.#flush(sessionId);
    this.#enqueue({ sessionId, turnId, seqs: [], key, hold: true, start: false, build: () => text });
  }

  // そのターンが厳しい設定か（カードの出口。知らないターンは厳しい側）
  strictOf(turnId: string | null): boolean {
    return this.#memo(turnId).strict;
  }

  async #recheck(): Promise<void> {
    if (this.#stopped) return;
    try {
      await this.#places.recheck();
    } catch (e) {
      if (e instanceof Unsafe) this.#unsafe(e);
      // Discord に訊けない時は次の回に
    }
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

  // ターンの覚え。開始の行を見ていないターン（途中から繋いだ・ターンが分からない）は厳しい側を既定にする
  #memo(turnId: string | null): TurnMemo {
    if (turnId === null) return { strict: true };
    let m = this.#turns.get(turnId);
    if (!m) {
      m = { strict: true };
      this.#turns.set(turnId, m);
      if (this.#turns.size > 1000) this.#turns.delete(this.#turns.keys().next().value!);
    }
    return m;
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
        this.#o.onHello?.();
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
      case "notice": return this.#o.onNotice?.(d);
      case "session": return this.#onSession(d);
      default: return;
    }
  }

  #liveOf(sessionId: string): Live {
    let l = this.#live.get(sessionId);
    if (!l) {
      const row = this.#o.store.thread(sessionId);
      l = { turnId: row?.turnId ?? null, strictNext: false, batchTurn: null, lines: [], seqs: [], hold: false, timer: null };
      // 前の回で開始を見たターンは、口の DB の覚え（厳しいか）を引き継ぐ
      if (row?.turnId && !this.#turns.has(row.turnId)) this.#turns.set(row.turnId, { strict: row.strict });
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
        const turnId = l.turn_id;
        // 開始を見たターンだけ、ふつうの設定から始める
        if (turnId !== null && !this.#turns.has(turnId)) this.#turns.set(turnId, { strict: false });
        const memo = this.#memo(turnId);
        this.#applyStrictNext(live, turnId);
        void this.#learnTurn(l.session_id, turnId);
        this.#enqueue({
          sessionId: l.session_id, turnId, seqs: [l.seq], hold: false, start: true,
          build: (_s, turn) => {
            const t = turn && turn.id === turnId ? turn : null;
            const who = t ?? (memo.via !== undefined || memo.origin !== undefined ? { ...(memo.via ? { via: memo.via } : {}), ...(memo.origin ? { origin: memo.origin } : {}) } : null);
            const original = [...originalText(text, who?.via)].slice(0, ORIGINAL_MAX).join("");
            return `開始 · 頼んだ人: ${requester(who)} · 原文:「${original}」`;
          },
        });
        return;
      }
      case "tool":
        this.#applyStrictNext(live, l.turn_id);
        return this.#add(l.session_id, l.turn_id, toolLine(l.body ?? {}, this.#o.home), l.seq, false);
      case "system":
        this.#applyStrictNext(live, l.turn_id);
        return this.#add(l.session_id, l.turn_id, systemLine(text, this.#o.home), l.seq, ALERT.test(text));
      default:
        return this.#done([l.seq]);   // 返事の途中の文は流さない
    }
  }

  // ターンが分からない時に受けた「許した承認」を、そのセッションの次の行のターンに付ける
  #applyStrictNext(live: Live, turnId: string | null): void {
    if (!live.strictNext || turnId === null) return;
    live.strictNext = false;
    this.#memo(turnId).strict = true;
  }

  // 開始の行の頼んだ人を、すぐに Server に訊いて覚える（列の送りを待つ間に次のターンへ移っても取り違えない）
  async #learnTurn(sessionId: string, turnId: string | null): Promise<void> {
    if (turnId === null) return;
    try {
      const r = await this.#o.server.call<{ turn?: TurnView }>("GET", `/api/sessions/${encodeURIComponent(sessionId)}`);
      if (r.turn?.id === turnId) {
        const m = this.#memo(turnId);
        if (r.turn.via !== undefined) m.via = r.turn.via;
        if (r.turn.origin !== undefined) m.origin = r.turn.origin;
      }
    } catch {
      // 引けなければ送る時に引く
    }
  }

  #add(sessionId: string, turnId: string | null, line: string, seq: number, hold: boolean): void {
    const live = this.#liveOf(sessionId);
    // 別のターンの行が溜まっていれば先に出す（1 通は 1 つのターンだけ）
    if (live.lines.length > 0 && live.batchTurn !== turnId) this.#flush(sessionId);
    if (live.lines.length === 0) live.batchTurn = turnId;
    live.lines.push(line);
    live.seqs.push(seq);
    live.hold ||= hold;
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
    const hold = live.hold;
    live.hold = false;
    const shown = lines.slice(0, BATCH_LINES);
    const rest = lines.length - shown.length;
    const body = shown.join("\n") + (rest > 0 ? `\nほか ${rest} 件` : "");
    this.#enqueue({ sessionId, turnId: live.batchTurn, seqs, hold, start: false, build: () => body });
  }

  // 承認の出来事: 承認待ちの 1 行・決まった 1 行（「承認待ち（道具） → 許した（オーナー · Discord）」の類。D7）・厳しさ（承認のターンで）
  #onApproval(a: any): void {
    if (typeof a?.session_id !== "string" || typeof a.id !== "string") return;
    this.#o.onApproval?.(a);
    const live = this.#liveOf(a.session_id);
    const turnId = typeof a.turn_id === "string" ? a.turn_id : live.turnId;
    const what = a.kind === "question" ? "質問待ち" : "承認待ち";
    const tool = typeof a.tool === "string" && a.kind !== "question" ? `（${clip(a.tool, 60)}）` : "";
    if (a.status === "pending") {
      this.#flush(a.session_id);
      this.#enqueue({ sessionId: a.session_id, turnId, seqs: [], key: `wait:${a.id}`, hold: false, start: false, build: () => `${what}${tool} → #右腕 のカード` });
      return;
    }
    if (a.status === "allowed" && strictApproval(a)) {
      if (turnId === null) live.strictNext = true;   // 捨てずに次の行のターンへ
      this.#memo(turnId).strict = true;
      if (this.#o.store.thread(a.session_id) && turnId === live.turnId) this.#o.store.setTurn(a.session_id, live.turnId, true);
    }
    if (["allowed", "denied", "expired", "cancelled"].includes(a.status)) {
      const { what: did, who } = decisionWords(a);
      this.#flush(a.session_id);
      this.#enqueue({ sessionId: a.session_id, turnId, seqs: [], key: `decided:${a.id}`, hold: false, start: false, build: () => `${what}${tool} → ${did}（${who}）` });
    }
  }

  #onSession(s: any): void {
    if (typeof s?.id !== "string" || typeof s.status !== "string" || LIVE.has(s.status)) return;
    const live = this.#live.get(s.id);
    if (!live || live.turnId === null) return;
    this.#flush(s.id);
    if (s.status === "idle") this.#enqueueEnd(s.id, live.turnId);
    live.turnId = null;
  }

  #enqueueEnd(sessionId: string, turnId: string): void {
    const key = `end:${turnId}`;
    if (this.#o.store.posted(key) || this.#queue.some((j) => j.key === key)) return;
    const memo = this.#memo(turnId);
    this.#enqueue({
      sessionId, turnId, seqs: [], key, hold: true, start: false,
      build: (_s, turn) => {
        if (!turn || turn.id !== turnId || turn.status !== "done" || !turn.digest) return null;
        if (turn.digest.secret.length > 0) memo.strict = true;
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

  #enqueue(j: Omit<Job, "nonce" | "firstAt" | "tries">): void {
    if (this.#stopped) return;
    this.#queue.push({ ...j, nonce: randomBytes(12).toString("hex"), firstAt: this.#now(), tries: 0 });
    while (this.#queue.length > OUTBOX_MAX) {
      // 送っている先頭は残し、次に古い物を捨てる
      const [dropped] = this.#queue.splice(1, 1);
      this.#o.log("Discord の口: 送れない投稿が溜まりすぎた。古い物を 1 通捨てた");
      this.#lost += 1;
      this.#settle(dropped!);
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
          const keep = job.hold ? this.#now() - job.firstAt < HOLD_MS : job.tries < POST_TRIES;
          if (keep) {
            const ms = Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(job.tries - 1, 10));
            if (!await this.#sleep(ms)) return;
            continue;
          }
          this.#o.log(job.hold ? `Discord の口: ${Math.round(HOLD_MS / 60_000)} 分送れなかったので 1 通捨てた` : `Discord の口: ${POST_TRIES} 回送れなかったので 1 通捨てた`);
          this.#lost += 1;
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
    let project: { id: string; name: string } | null = null;
    try {
      await this.#flag();
      const r = await server.call<{ session: SessionView; turn?: TurnView }>("GET", `/api/sessions/${encodeURIComponent(job.sessionId)}`);
      const content = job.build(r.session, r.turn ?? null);
      if (content === null) return "done";
      project = r.session.project;
      stage = "channel";
      channel = await this.#places.ensureProject(r.session.project);
      if (!this.#places.inGuild(channel)) throw new Error("channel が設定の guild の置き場でない");
      stage = "hook";
      const hook = await this.#places.ensureHook(channel);
      stage = "thread";
      const th = await this.#places.ensureThread(channel, r.session);
      const memo = this.#memo(job.turnId);
      if (job.start && job.turnId !== null) store.setTurn(job.sessionId, job.turnId, memo.strict);
      else if (th.created) store.setTurn(job.sessionId, this.#live.get(job.sessionId)?.turnId ?? null, memo.strict);
      const text = (th.created ? `Server: ${r.session.server.name} · プロジェクト: ${r.session.project.name}\n` : "") + content;
      const out = outlet(text, { strict: memo.strict, secrets: [this.#o.token] });
      const name = outletLine(`Claude · ${r.session.server.name}`, 80);
      stage = "post";
      await this.#post(hook, th.threadId, out.text, name.masked > 0 ? "Claude" : name.text, job.nonce);
      // 戻った: 捨てた数を 1 通だけ知らせる
      if (this.#lost > 0) {
        const n = this.#lost;
        this.#lost = 0;
        await this.#post(hook, th.threadId, `この間の ${n} 通は出せませんでした（Discord に送れなかった）`, name.masked > 0 ? "Claude" : name.text, randomBytes(12).toString("hex"))
          .catch(() => { this.#lost += n; });
      }
      return "done";
    } catch (e) {
      if (e instanceof Disabled) {
        this.#disable();
        return "drop";
      }
      if (e instanceof Unsafe) {
        this.#unsafe(e);
        return "drop";
      }
      if (e instanceof CategoryFull) {
        await this.#notifyFull(project);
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
          if (stage === "post") store.forgetThread(job.sessionId);   // スレッドが消えた
          else if (channel !== null) store.forgetChannel(channel);    // channel が消えた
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

  async #post(hook: { webhookId: Snowflake; token: string }, threadId: Snowflake, content: string, username: string, nonce: string): Promise<void> {
    await this.#o.rest.executeWebhook(hook.webhookId, hook.token, {
      content,
      username,
      allowed_mentions: { parse: [] },
      flags: MessageFlag.SuppressNotifications | MessageFlag.SuppressEmbeds,
      nonce,
      enforce_nonce: true,
    }, { threadId, wait: true });
  }

  // category の中が上限: そのプロジェクトの channel は作らず、#右腕 に 1 通だけ知らせる（Bot の投稿。鳴らさない）
  async #notifyFull(project: { id: string; name: string } | null): Promise<void> {
    const key = `full:${project?.id ?? ""}`;
    if (this.#o.store.posted(key)) return;
    this.#o.store.markPosted(key);
    this.#o.log("Discord の口: category の中が上限に達したので、プロジェクトの channel を作らない");
    const hand = this.#places.hand;
    if (hand === null) return;
    const name = project ? outletLine(project.name, 80).text : "?";
    await this.#o.rest.createMessage(hand, {
      content: outlet(`category の中の channel が上限に達したので、プロジェクト「${name}」の進み具合を出せません。使わない channel を消してください`).text,
      allowed_mentions: { parse: [] },
      flags: MessageFlag.SuppressNotifications | MessageFlag.SuppressEmbeds,
    }).catch(() => undefined);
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
