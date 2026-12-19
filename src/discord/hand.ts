// 口の側の右腕との受け渡し（docs/design/discord.md §1・§1.1・§2・§2.1・§5・§6。D9a）。
// - 受ける発言: 設定の guild の、`#右腕`・プロジェクトの channel・セッションのスレッドに、オーナー（設定の owner_user_id）が書いた
//   普通の投稿と返信だけ。Bot・webhook・ほかの人・system の投稿・ほかの場所は右腕に渡さない（読みもしない。データとしても見せない）
// - 中身は本文だけ。添付（ファイル・スタンプ）は「（添付あり（未対応））」の 1 行に替える。埋め込み・返信の引用は渡さない
// - 渡し方: 札を取り（A29。プロジェクトの channel・スレッドはそのプロジェクトの札）、Server に積む（A35。頭の [場所=…] は Server が付ける）。
//   右腕が来ていない・溜まっている時は、決まった文「右腕は今答えられない」をその場所に出す（右腕に頼らない）
// - 返事: Server から受け（A38）、出口の関数（伏せ・記法の無害化）を通し、2000 字ずつ（UTF-16）に分けて、発言の在った場所に Bot の投稿で出す。
//   「今答えられない」の印は決まった文に替える。鳴らすのは `#右腕` だけ（プロジェクトの channel・スレッドは鳴らさない）。mention は出さない
// - 出来事起点の返事（D9b）: Server が `to:"hand"` で返す。`#右腕` に、どのセッションの件か（head。出口を通す）とスレッドへのリンクを頭に付けて出す。
//   鳴らすか（mention）は Server が決めた物（誤り・中断・続きを送らなかった終わりの報告）。右腕の 1 行の知らせ（会話を引き継げなかった）も `#右腕` に
// - 古い発言（右腕・口が落ちていた間に書かれ、繋ぎ直しで届いた物）は、投稿の時刻から OLD_MESSAGE_MS を過ぎていれば（時刻が無ければも）
//   札を取らずに捨て、捨てた数を #右腕 に 1 行まとめて出す
// - 転送（forward。参照の型が転送の投稿）・埋め込み・返信の引用の中身は右腕に渡さない（本文だけ）
// - 短い発言に前の発言を足す件（§2.1）は、設計に「短い」の決めが無いので入れていない
import { setTimeout as delay } from "node:timers/promises";
import { ApiError } from "../cli/client.ts";
import { ringOf, type Ring, type RingEvent } from "../core/ring.ts";
import { outlet, outletLine } from "../outlet/outlet.ts";
import type { Places } from "./places.ts";
import type { ServerApi } from "./progress.ts";
import type { Rest } from "./rest.ts";
import { mentionHead, ringed } from "./ring.ts";
import type { PortStore } from "./store.ts";
import { MessageType, type MessageCreate, type Snowflake } from "./types.ts";

export const POST_MAX = 2000;                 // 1 通の上限（UTF-16 で数える。§0.4）
export const REPLY_TEXT_MAX = 6000;           // 出口に通す返事の上限（字）。Server の HAND_REPLY_MAX と同じ
export const REPLY_POSTS_MAX = 4;             // 1 つの返事を分ける通の上限
export const ATTACHMENT_NOTE = "（添付あり（未対応））";
export const MESSAGE_TEXT_MAX = 4000;         // 右腕に渡せる発言の上限（UTF-16。Server の GRANT_TEXT_MAX と同じ。添付の 1 行を含む）
export const TOO_LONG_TEXT = `右腕は受けられない（発言が長すぎる。${MESSAGE_TEXT_MAX} 字まで）。分けて書いてください`;
export const POLL_WAIT_MS = 20_000;
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
export const OLD_MESSAGE_MS = 10 * 60_000;   // これより古い発言は右腕に渡さない（D9b。設計に数が無いので札の 10 分と同じ）
export const OLD_NOTE_DELAY_MS = 2_000;      // 捨てた古い発言の数をまとめて #右腕 に 1 行出すまでの待ち
export const oldText = (n: number): string => `古い発言 ${n} 件は受けなかった（右腕か口が落ちていた間の発言）。要る物は書き直してください`;

export const UNAVAILABLE_TEXT: Record<string, string> = {
  down: "右腕は今答えられない（落ちている・上がり直し中）。カードと進み具合はこのまま出ます。急ぐ時は CLI で",
  quota: "右腕は今答えられない（利用枠の上限）。カードと進み具合はこのまま出ます。急ぐ時は CLI で",
  limit: "右腕は今答えられない（1 時間に答える数の上限）。少し待ってから書いてください。急ぐ時は CLI で",
  busy: "右腕は今答えられない（発言が溜まっている）。少し待ってから書いてください",
};

export type HandRest = Pick<Rest, "createMessage">;

export type HandLinkOptions = {
  server: ServerApi;
  rest: HandRest;
  store: PortStore;
  places: Places;
  guildId: Snowflake;
  ownerId: Snowflake;
  token: string;
  log: (line: string) => void;
  onDisabled: () => void;
  pollWaitMs?: number;
  retryBaseMs?: number;
  now?: () => number;
};

type ServerReply = { reply_to: string; channel_id?: string; text?: string; unavailable?: string; to?: "hand"; session_id?: string; head?: string; mention?: boolean };
const HEAD_MAX = 120;

export type Place = { kind: "hand" } | { kind: "project"; projectId: string } | { kind: "session"; projectId: string; sessionId: string };

const utf16 = (s: string): number => s.length;
const fences = (s: string): number => (s.match(/```/g) ?? []).length;

// 2000 字（UTF-16）ずつに分ける。行の切れ目で切り、``` の中で切れたら閉じて次の通で開き直す。上限の通を超えた分は切る
export function splitPosts(text: string, max = POST_MAX, posts = REPLY_POSTS_MAX): string[] {
  const out: string[] = [];
  let rest = text;
  const room = max - 8;   // 閉じの ``` の分を空ける
  while (utf16(rest) > max && out.length < posts - 1) {
    let i = rest.lastIndexOf("\n", room);
    if (i < room / 2) i = room;
    const c = rest.charCodeAt(i - 1);
    if (c >= 0xd800 && c <= 0xdbff) i--;   // サロゲートの組を割らない
    let head = rest.slice(0, i);
    rest = rest.slice(i).replace(/^\n/, "");
    if (fences(head) % 2 === 1) {
      head += "\n```";
      rest = "```\n" + rest;
    }
    out.push(head);
  }
  if (utf16(rest) > max) {
    const mark = "…［切った］";
    let cut = max - mark.length - 4;
    const c = rest.charCodeAt(cut - 1);
    if (c >= 0xd800 && c <= 0xdbff) cut--;
    rest = rest.slice(0, cut);
    if (fences(rest) % 2 === 1) rest += "\n```";
    rest += mark;
  }
  out.push(rest);
  return out;
}

// 返事を Discord に出す形に（出口の関数 → 分ける）
export function replyPosts(text: string, secrets: readonly string[]): string[] {
  return splitPosts(outlet(text, { max: REPLY_TEXT_MAX, secrets }).text);
}

// 右腕に渡す本文（本文だけ。添付は 1 行に替える）。空なら null
export function messageText(m: Pick<MessageCreate, "content" | "attachments" | "sticker_items">): string | null {
  const body = (m.content ?? "").trim();
  const attached = (m.attachments?.length ?? 0) > 0 || (m.sticker_items?.length ?? 0) > 0;
  const t = [body, attached ? ATTACHMENT_NOTE : ""].filter((x) => x !== "").join("\n");
  return t === "" ? null : t;
}

// 口の置き場（#右腕・プロジェクトの channel・セッションのスレッド）。ほかの場所は null（/san もここでだけ受ける。D11）
export function placeOf(o: { store: PortStore; places: Pick<Places, "hand">; guildId: Snowflake }, channelId: Snowflake): Place | null {
  const { store, places, guildId } = o;
  if (places.hand !== null && channelId === places.hand) return { kind: "hand" };
  const key = store.placeKeyOf(channelId);
  if (key?.startsWith("project:") && store.placeIn(channelId, guildId)) return { kind: "project", projectId: key.slice("project:".length) };
  const th = store.threadBy(channelId);
  if (th && store.placeIn(th.channelId, guildId)) {
    const pk = store.placeKeyOf(th.channelId);
    if (pk?.startsWith("project:")) return { kind: "session", projectId: pk.slice("project:".length), sessionId: th.sessionId };
  }
  return null;
}

export class HandLink {
  readonly #o: HandLinkOptions;
  readonly #ac = new AbortController();
  #stopped = false;
  #oldDropped = 0;
  #oldTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: HandLinkOptions) {
    this.#o = o;
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  stop(): void {
    this.#stopped = true;
    this.#ac.abort();
    if (this.#oldTimer) clearTimeout(this.#oldTimer);
  }

  // 発言の場所。受けない場所は null
  #place(channelId: Snowflake): Place | null {
    return placeOf(this.#o, channelId);
  }

  // MESSAGE_CREATE。受けない物は黙って捨てる（ログにも中身を書かない）
  async onMessage(m: MessageCreate): Promise<void> {
    const { ownerId, guildId, server, log } = this.#o;
    if (this.#stopped) return;
    if (m.guild_id !== guildId) return;
    if (m.author?.id !== ownerId || m.author.bot === true || m.webhook_id !== undefined) return;
    if (m.type !== undefined && m.type !== MessageType.Default && m.type !== MessageType.Reply) return;
    const place = this.#place(m.channel_id);
    if (!place) return;
    // 時刻の無い・読めない発言も捨てる側に倒す。捨てた数は #右腕 に 1 回まとめて
    const at = m.timestamp === undefined ? NaN : Date.parse(m.timestamp);
    if (!Number.isFinite(at) || (this.#o.now ?? Date.now)() - at > OLD_MESSAGE_MS) {
      log(`Discord の口: ${OLD_MESSAGE_MS / 60_000} 分より前（か時刻の無い）発言は右腕に渡さない（落ちていた間の発言）`);
      this.#oldDropped++;
      this.#oldTimer ??= setTimeout(() => {
        const n = this.#oldDropped;
        this.#oldDropped = 0;
        this.#oldTimer = null;
        const hand = this.#o.places.hand;
        if (!this.#stopped && hand !== null && n > 0) void this.#post(hand, { kind: "hand" }, oldText(n), "old_messages");
      }, OLD_NOTE_DELAY_MS);
      return;
    }
    const text = messageText(m);
    if (text === null) return;
    if (text.length > MESSAGE_TEXT_MAX) return this.#post(m.channel_id, place, TOO_LONG_TEXT);   // 札を取らない
    const projectId = place.kind === "hand" ? null : place.projectId;
    let grant: string;
    try {
      const g = await server.call<{ grant: string }>("POST", "/api/grants", { actor_user_id: m.author.id, message_id: m.id, text, ...(projectId ? { project_id: projectId } : {}) });
      grant = g.grant;
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") return this.#o.onDisabled();
      log(`Discord の口: 右腕に渡す札を取れない（${e instanceof ApiError ? e.code : e instanceof Error ? e.message : String(e)}）`);
      if (!(e instanceof ApiError && e.code === "grant_exists")) await this.#post(m.channel_id, place, UNAVAILABLE_TEXT.down!);
      return;
    }
    try {
      await server.call("POST", "/api/hand/messages", {
        message_id: m.id, channel_id: m.channel_id, text, grant,
        ...(projectId ? { project_id: projectId } : {}), ...(place.kind === "session" ? { session_id: place.sessionId } : {}),
      });
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") return this.#o.onDisabled();
      const why = e instanceof ApiError ? (e.code === "hand_busy" ? "busy" : "down") : "down";
      if (!(e instanceof ApiError && (e.code === "hand_down" || e.code === "hand_busy"))) log(`Discord の口: 右腕に渡せない（${e instanceof ApiError ? e.code : e instanceof Error ? e.message : String(e)}）`);
      await this.#post(m.channel_id, place, UNAVAILABLE_TEXT[why]!);
    }
  }

  // 出す（出口の関数を通す。鳴らすのは #右腕 だけ）。失敗はログだけ
  async #post(channelId: Snowflake, place: Place | null, text: string, e: RingEvent = "hand_reply"): Promise<void> {
    // #右腕 の返事は表のとおり（plain）。プロジェクトの channel・スレッドは鳴らさない（progress と同じ quiet）
    const ring = place?.kind === "hand" ? ringOf(e) : "quiet";
    for (const content of replyPosts(text, [this.#o.token])) {
      try {
        await this.#o.rest.createMessage(channelId, ringed(ring === "mention" ? "quiet" : ring, this.#o.ownerId, content));
      } catch (e) {
        this.#o.log(`Discord の口: 右腕の返事を出せない（${e instanceof Error ? e.message : String(e)}）`);
        return;
      }
    }
  }

  // 出来事起点の返事・右腕の知らせを #右腕 に（D9b）。頭にどのセッションの件か（出口を通す）とスレッドへのリンク。鳴らすのは Server が決めた時だけ
  async #postHand(x: ServerReply): Promise<void> {
    const { places, store, ownerId, token } = this.#o;
    const hand = places.hand;
    if (hand === null || x.text === undefined) {
      this.#o.log("Discord の口: #右腕 がまだ無いので、右腕の報告の返事を出さない");
      return;
    }
    const th = x.session_id === undefined ? null : store.thread(x.session_id);
    // 鳴らすのは Server が決めた時だけ（表は src/core/ring.ts の report_*）。右腕の 1 行の知らせ（head の無い物）は hand_note（鳴らさない）
    const ring: Ring = x.mention === true ? "mention" : "quiet";
    const head = [
      ...(x.head === undefined ? [] : [`【${outletLine(x.head, HEAD_MAX).text}】`]),
      ...(th ? [`→ <#${th.threadId}>`] : []),
    ].join(" ");
    const body = outlet(x.text, { max: REPLY_TEXT_MAX, secrets: [token] }).text;
    // mention は分ける前に頭へ入れる（分けた後に足すと 1 通目が 2000 字を超えて Discord が 400 を返し、報告ごと出ない）
    const text = head === "" ? body : `${head}\n${body}`;
    const parts = splitPosts(ring === "mention" ? mentionHead(ownerId) + text : text);
    for (const [i, content] of parts.entries()) {
      try {
        await this.#o.rest.createMessage(hand, ringed(ring, ownerId, content, i === 0));
      } catch (e) {
        this.#o.log(`Discord の口: 右腕の報告の返事を出せない（${e instanceof Error ? e.message : String(e)}）`);
        return;
      }
    }
  }

  // 返事の受け取り（A38）。止めるまで
  async run(): Promise<void> {
    let fails = 0;
    const wait = this.#o.pollWaitMs ?? POLL_WAIT_MS;
    while (!this.#stopped) {
      try {
        const r = await this.#o.server.call<{ replies: ServerReply[] }>("GET", `/api/hand/replies?wait=${wait}`);
        fails = 0;
        for (const x of r.replies ?? []) {
          if (this.#stopped) return;
          if (x.to === "hand") {
            await this.#postHand(x);
            continue;
          }
          if (x.channel_id === undefined) continue;
          const place = this.#place(x.channel_id);
          if (!place) {
            this.#o.log("Discord の口: 右腕の返事の場所がもう置き場に無いので出さない");
            continue;
          }
          await this.#post(x.channel_id, place, x.text ?? UNAVAILABLE_TEXT[x.unavailable ?? "down"] ?? UNAVAILABLE_TEXT.down!);
        }
      } catch (e) {
        if (this.#stopped) return;
        if (e instanceof ApiError && e.code === "discord_off") return this.#o.onDisabled();
        const ms = Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(fails++, 30));
        try {
          await delay(ms, undefined, { signal: this.#ac.signal });
        } catch {
          return;
        }
      }
    }
  }
}
