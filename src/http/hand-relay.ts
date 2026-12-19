// 口と右腕の受け渡し（docs/design/discord.md §1 の図「右腕 ◀── 発言 ── Server」・§2・§2.1。D9a）。Server のメモリだけに持つ（台帳に書かない）。
// - 口（via=discord）が、オーナーの発言を札（A29）と一緒に積む（A35）。Server が頭に場所の 1 行（[場所=…]）を付ける
// - 右腕（via=hand）が待ち受けで受け取る（A36。長く待つ GET）。受け取りに来ているかで「右腕が生きている」を見る
// - 右腕の返事（か「今答えられない」の印）は、発言の在った channel に返す（A37 → 口が A38 で受け取って Bot の投稿にする）
// 右腕が生きていない・列が一杯の時は積まずに断り（503 hand_down・429 hand_busy）、札をその場で失効させる（口が「右腕は今答えられない」を出す）。
// 右腕が来なくなって HAND_ALIVE_MS が過ぎたら、返事の無い発言（積んだまま・受け取ったまま）に「今答えられない」の印を返し、札を失効させる（sweep）。
// Server の上げ直しで列は消える（札も Server の起動で失効する。src/core/grants.ts）。
// 出来事起点（D9b。hand-reports.ts）: Server が作った報告を同じ列に積む（口を通さない）。返事は `#右腕` に、どのセッションの件かを頭に付けて出す
// （channel は口が決める）。右腕が生きていない・列が一杯の時は積まずに捨て、数だけ残す（dropped）。「今答えられない」の印も口に返さず数える
// （進み具合とカードは口が今までどおり出すので、報告が届かなくてもオーナーは困らない）。右腕からの 1 行の知らせ（note）も `#右腕` に出す。
import { CoreError } from "../core/store.ts";
import type { Clock } from "../ports.ts";

export const HAND_WAIT_MAX_MS = 25_000;      // 長く待つ GET の上限（Server の requestTimeout 60 秒の内）
export const HAND_ALIVE_MS = 60_000;         // 最後に受け取りに来てからこの間は生きているとみる
export const HAND_QUEUE_MAX = 10;            // 右腕への発言の列の上限
export const HAND_REPLY_MAX = 6000;          // 右腕の返事の上限（口が 2000 字ずつ 3 通まで）。超えた分は切る
export const HAND_KNOWN_MS = 60 * 60_000;    // 返事を返せる発言の覚え（積んでからこの間）
export const REPLY_QUEUE_MAX = 50;           // 口への返事の列の上限（口が落ちている間。超えたら古い物から捨てる）

export type Unavailable = "down" | "quota" | "limit" | "busy";
export const UNAVAILABLE: readonly Unavailable[] = ["down", "quota", "limit", "busy"];

// kind: owner = オーナーの発言（口が積む）・event = 出来事起点の報告（Server が積む。message_id は Server の id、grant は続きの札か null）
export type HandMessage = { id: string; kind: "owner" | "event"; message_id: string; text: string; grant: string | null; at: number };
// to: hand = `#右腕` に出す（出来事起点の返事・右腕の知らせ。channel_id は無い）。head はどのセッションの件か（口が出口を通して頭に付ける）
export type HandReply = {
  reply_to: string; channel_id?: string; text?: string; unavailable?: Unavailable;
  to?: "hand"; session_id?: string; head?: string; mention?: boolean;
};
// 出来事起点の報告の覚え（返事の出し方）。ring は鳴らすかの表（src/core/ring.ts）の出来事。A37 が続きを送ったかを見て決める（D11）
export type HandEvent = { sessionId: string; head: string; ring: "report_done" | "report_failed" | "report_interrupted" };

type Waiter<T> = { resolve: (items: T[]) => void };

// 積む列と、待っている受け手。積んだら最初の受け手に全部渡す
class LongPoll<T> {
  readonly items: T[] = [];
  readonly #waiters: Waiter<T>[] = [];

  get waiting(): number {
    return this.#waiters.length;
  }

  push(item: T): void {
    this.items.push(item);
    const w = this.#waiters.shift();
    if (w) w.resolve(this.items.splice(0));
  }

  // 在れば全部すぐ。無ければ waitMs 待つ（closed で受け手が居なくなったら列に残す）
  take(waitMs: number, closed: Promise<void>): Promise<T[]> {
    if (this.items.length > 0 || waitMs <= 0) return Promise.resolve(this.items.splice(0));
    return new Promise((resolve) => {
      const w: Waiter<T> = { resolve: (items) => { clearTimeout(timer); resolve(items); } };
      const drop = (): void => {
        const i = this.#waiters.indexOf(w);
        if (i >= 0) this.#waiters.splice(i, 1);
      };
      const timer = setTimeout(() => {
        drop();
        resolve([]);
      }, waitMs);
      void closed.then(() => {
        drop();
        clearTimeout(timer);
        resolve([]);
      });
      this.#waiters.push(w);
    });
  }

  // 待っている受け手を全部空で帰す（Server を閉じる時）
  release(): void {
    for (const w of this.#waiters.splice(0)) w.resolve([]);
  }
}

export class HandRelay {
  readonly #clock: Clock;
  readonly #messages = new LongPoll<HandMessage>();
  readonly #replies = new LongPoll<HandReply>();
  readonly #known = new Map<string, { channelId: string | null; grant: string | null; at: number; event?: HandEvent }>();   // message_id → 返す channel・札
  #lastPoll = -Infinity;
  #seq = 0;
  #dropped = 0;    // 右腕に渡さずに捨てた報告の数（落ちていた・溜まっていた・上限・今答えられない）

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  // 右腕が受け取りに来ている（待っている）か、最後に来てから HAND_ALIVE_MS の内
  alive(): boolean {
    return this.#messages.waiting > 0 || this.#clock.now() - this.#lastPoll <= HAND_ALIVE_MS;
  }

  #forget(): void {
    const old = this.#clock.now() - HAND_KNOWN_MS;
    for (const [k, v] of this.#known) if (v.at < old) this.#known.delete(k);
  }

  // 口が積む。断る時は CoreError（呼び手が札を失効させる）
  enqueue(m: { messageId: string; channelId: string; text: string; grant: string }): HandMessage {
    this.#forget();
    if (this.#known.has(m.messageId)) throw new CoreError(409, "message_exists", "同じ発言はもう右腕に渡した");
    if (!this.alive()) throw new CoreError(503, "hand_down", "右腕が受け取りに来ていない（落ちている・上がり直し中）");
    if (this.#messages.items.length >= HAND_QUEUE_MAX) throw new CoreError(429, "hand_busy", `右腕への発言が ${HAND_QUEUE_MAX} 件溜まっている`);
    const at = this.#clock.now();
    const msg: HandMessage = { id: `h${at.toString(36)}${(this.#seq++).toString(36)}`, kind: "owner", message_id: m.messageId, text: m.text, grant: m.grant, at };
    this.#known.set(m.messageId, { channelId: m.channelId, grant: m.grant, at });
    this.#messages.push(msg);
    return msg;
  }

  // 報告を積める（右腕が生きていて列に空きが在る）か
  room(): boolean {
    return this.alive() && this.#messages.items.length < HAND_QUEUE_MAX;
  }

  get dropped(): number {
    return this.#dropped;
  }

  // 捨てた報告を数える（積む前に断った時。hand-reports.ts）
  drop(): void {
    this.#dropped++;
  }

  // 出来事起点の報告を積む（Server の中から。hand-reports.ts）。積めなければ数えて false
  enqueueEvent(m: { text: string; grant: string | null; event: HandEvent }): boolean {
    this.#forget();
    if (!this.room()) {
      this.#dropped++;
      return false;
    }
    const at = this.#clock.now();
    const id = `e${at.toString(36)}${(this.#seq++).toString(36)}`;
    this.#known.set(id, { channelId: null, grant: m.grant, at, event: m.event });
    this.#messages.push({ id, kind: "event", message_id: id, text: m.text, grant: m.grant, at });
    return true;
  }

  // 右腕のターンの元の発言（返事の前だけ）。owner = オーナーの発言・event = 報告（どのセッションの報告か）。知らない・返した後は null
  turnOf(messageId: string): { kind: "owner" } | { kind: "event"; sessionId: string } | null {
    const k = this.#known.get(messageId);
    if (!k) return null;
    return k.event ? { kind: "event", sessionId: k.event.sessionId } : { kind: "owner" };
  }

  // 返事の前に、出来事起点の報告かを引く（A37 が鳴らすかを決める）
  eventOf(replyTo: string): (HandEvent & { grant: string | null }) | null {
    const k = this.#known.get(replyTo);
    return k?.event ? { ...k.event, grant: k.grant } : null;
  }

  // 右腕の 1 行の知らせ（会話を引き継げなかった、など。文は Server の決まった物）を `#右腕` に出す
  note(text: string): void {
    if (this.#replies.items.length >= REPLY_QUEUE_MAX) this.#replies.items.shift();
    this.#replies.push({ reply_to: `n${this.#clock.now().toString(36)}${(this.#seq++).toString(36)}`, to: "hand", text });
  }

  // 右腕が受け取る（A36）
  async takeMessages(waitMs: number, closed: Promise<void>): Promise<HandMessage[]> {
    this.#lastPoll = this.#clock.now();
    try {
      return await this.#messages.take(waitMs, closed);
    } finally {
      this.#lastPoll = this.#clock.now();
    }
  }

  // 右腕が返す（A37）。知らない・もう返した発言は 404。返事は 1 つの発言に 1 つ。
  // 出来事起点の物は `#右腕` 宛てにし、mention（A37 が決めた鳴らすか）を付ける。「今答えられない」の印は口に返さず捨てて数える
  reply(r: { replyTo: string; text?: string; unavailable?: Unavailable; mention?: boolean }): void {
    this.#forget();
    const k = this.#known.get(r.replyTo);
    if (!k) throw new CoreError(404, "unknown_message", "返す先の発言を知らない（もう返した・古い・渡していない）");
    this.#known.delete(r.replyTo);
    let text = r.text;
    if (text !== undefined && [...text].length > HAND_REPLY_MAX) text = [...text].slice(0, HAND_REPLY_MAX - 6).join("") + "…［切った］";
    if (k.event) {
      if (text === undefined) {
        this.#dropped++;
        return;
      }
      if (this.#replies.items.length >= REPLY_QUEUE_MAX) this.#replies.items.shift();
      this.#replies.push({ reply_to: r.replyTo, to: "hand", session_id: k.event.sessionId, head: k.event.head, text, mention: r.mention === true });
      return;
    }
    if (this.#replies.items.length >= REPLY_QUEUE_MAX) this.#replies.items.shift();
    this.#replies.push({ reply_to: r.replyTo, channel_id: k.channelId!, ...(text === undefined ? {} : { text }), ...(r.unavailable ? { unavailable: r.unavailable } : {}) });
  }

  // 右腕が来なくなった（生きていない）時、返事の無い発言の全部に「down」を返し、列を空にする。失効させる札を返す（呼び手が A30 と同じく失効）
  sweep(): string[] {
    if (this.alive() || this.#known.size === 0) return [];
    this.#messages.items.splice(0);
    const grants: string[] = [];
    for (const [messageId, k] of this.#known) {
      if (k.grant !== null) grants.push(k.grant);
      if (k.event) {
        this.#dropped++;   // 報告は口に返さず数えるだけ
        continue;
      }
      if (this.#replies.items.length >= REPLY_QUEUE_MAX) this.#replies.items.shift();
      this.#replies.push({ reply_to: messageId, channel_id: k.channelId!, unavailable: "down" });
    }
    this.#known.clear();
    return grants;
  }

  // 口が受け取る（A38）
  takeReplies(waitMs: number, closed: Promise<void>): Promise<HandReply[]> {
    return this.#replies.take(waitMs, closed);
  }

  close(): void {
    this.#messages.release();
    this.#replies.release();
  }
}
