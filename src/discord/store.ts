// 口の DB（docs/design/discord.md §4 の「数と置き場」: 対応表と webhook の URL は口の DB。D6）。
// 置き場は Server の置き場の下の discord.sqlite（0600。フォルダは 0700）。Server の台帳とは別のファイルで、移行の並びも別（src/discord/migrations）。
// webhook の token は秘密: ここから読む物はログ・audit に出さない（口の redact に通す）。
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { openLedger } from "../db/open.ts";
import type { Snowflake } from "./types.ts";

export const PORT_MIGRATIONS = fileURLToPath(new URL("./migrations/", import.meta.url));
export const PORT_DB = "discord.sqlite";
export const POSTED_KEEP_MS = 7 * 24 * 60 * 60_000;   // 出した印を残す長さ（これより古い印は起動時に消す）

export function portDbPath(dataDir: string): string {
  return join(dataDir, PORT_DB);
}

export type Hook = { channelId: Snowflake; webhookId: Snowflake; token: string };
export type ThreadRow = { sessionId: string; channelId: Snowflake; threadId: Snowflake; turnId: string | null; strict: boolean; updatedAt: number };

// カード（D7。003-cards）。parts は分けた通（最後の通にボタン）、spec は押せる物
export type CardState = "posting" | "live" | "dead" | "final";
export type CardPart = { text: string; nonce: string; id: Snowflake | null };
export type CardSpec = {
  kind: "permission" | "question";
  allow: boolean;                     // 許すボタンを出した（危険の印・伏せ・切った物は出さない）
  deny: boolean;                      // 断るボタンを出した
  question?: { text: string; labels: string[]; multi: boolean; other: boolean };   // 答えられる質問（1 つだけ）。labels は台帳の生の値
  pin?: { about: string };            // 危険の印の［許す…］（D8。押すと PIN の modal）。about は modal に出す要点（道具・命令の頭・危険の理由）
};
export type CardRow = {
  approvalId: string; sessionId: string; channelId: Snowflake; parts: CardPart[]; messageId: Snowflake | null; content: string;
  contentSha256: string | null; inputSha256: string; spec: CardSpec; state: CardState; createdAt: number;
};

export class PortStore {
  readonly db: DatabaseSync;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.db = openLedger(path, { dir: PORT_MIGRATIONS, now });
    this.#now = now;
    this.db.prepare("DELETE FROM posted WHERE at < ?").run(now() - POSTED_KEEP_MS);
    this.db.prepare("DELETE FROM cards WHERE updated_at < ?").run(now() - POSTED_KEEP_MS);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  // 設定の guild と覚えの guild が違えば、置き場・webhook・スレッドの覚えを全部忘れる（別の guild へ出さない）
  useGuild(guildId: Snowflake): boolean {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = 'guild_id'").get() as { value: string } | undefined;
    if (r?.value === guildId) return false;
    this.db.exec("DELETE FROM places; DELETE FROM webhooks; DELETE FROM threads;");
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('guild_id', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(guildId);
    return r !== undefined;
  }

  // 置き場の channel の id（その guild の物だけ）
  place(key: string, guildId: Snowflake): Snowflake | null {
    return (this.db.prepare("SELECT channel_id FROM places WHERE key = ? AND guild_id = ?").get(key, guildId) as { channel_id: string } | undefined)?.channel_id ?? null;
  }

  // channel がその guild の置き場か
  placeIn(channelId: Snowflake, guildId: Snowflake): boolean {
    return this.db.prepare("SELECT 1 FROM places WHERE channel_id = ? AND guild_id = ?").get(channelId, guildId) !== undefined;
  }

  placeKeyOf(channelId: Snowflake): string | null {
    return (this.db.prepare("SELECT key FROM places WHERE channel_id = ?").get(channelId) as { key: string } | undefined)?.key ?? null;
  }

  placeIds(): Snowflake[] {
    return (this.db.prepare("SELECT channel_id FROM places").all() as { channel_id: string }[]).map((r) => r.channel_id);
  }

  setPlace(key: string, channelId: Snowflake, guildId: Snowflake): void {
    this.db.prepare("INSERT INTO places (key, channel_id, guild_id) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET channel_id = excluded.channel_id, guild_id = excluded.guild_id")
      .run(key, channelId, guildId);
  }

  // channel が消えた: その channel を指す置き場・webhook・スレッドを忘れる
  forgetChannel(channelId: Snowflake): void {
    this.db.prepare("DELETE FROM places WHERE channel_id = ?").run(channelId);
    this.db.prepare("DELETE FROM webhooks WHERE channel_id = ?").run(channelId);
    this.db.prepare("DELETE FROM threads WHERE channel_id = ?").run(channelId);
  }

  hook(channelId: Snowflake): Hook | null {
    const r = this.db.prepare("SELECT webhook_id, token FROM webhooks WHERE channel_id = ?").get(channelId) as { webhook_id: string; token: string } | undefined;
    return r ? { channelId, webhookId: r.webhook_id, token: r.token } : null;
  }

  setHook(h: Hook): void {
    this.db.prepare("INSERT INTO webhooks (channel_id, webhook_id, token) VALUES (?, ?, ?) ON CONFLICT (channel_id) DO UPDATE SET webhook_id = excluded.webhook_id, token = excluded.token")
      .run(h.channelId, h.webhookId, h.token);
  }

  forgetHook(channelId: Snowflake): void {
    this.db.prepare("DELETE FROM webhooks WHERE channel_id = ?").run(channelId);
  }

  // ログの伏せに渡す（webhook の token の全部）
  hookTokens(): string[] {
    return (this.db.prepare("SELECT token FROM webhooks").all() as { token: string }[]).map((r) => r.token);
  }

  thread(sessionId: string): ThreadRow | null {
    const r = this.db.prepare("SELECT * FROM threads WHERE session_id = ?").get(sessionId) as
      { session_id: string; channel_id: string; thread_id: string; turn_id: string | null; strict: number; updated_at: number } | undefined;
    return r ? { sessionId: r.session_id, channelId: r.channel_id, threadId: r.thread_id, turnId: r.turn_id, strict: r.strict === 1, updatedAt: r.updated_at } : null;
  }

  // スレッドの id からセッション（オーナーの発言の場所。D9a）
  threadBy(threadId: Snowflake): ThreadRow | null {
    const r = this.db.prepare("SELECT session_id FROM threads WHERE thread_id = ?").get(threadId) as { session_id: string } | undefined;
    return r ? this.thread(r.session_id) : null;
  }

  threads(): ThreadRow[] {
    return (this.db.prepare("SELECT session_id FROM threads ORDER BY updated_at").all() as { session_id: string }[]).map((r) => this.thread(r.session_id)!);
  }

  setThread(sessionId: string, channelId: Snowflake, threadId: Snowflake): void {
    this.db.prepare(
      `INSERT INTO threads (session_id, channel_id, thread_id, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (session_id) DO UPDATE SET channel_id = excluded.channel_id, thread_id = excluded.thread_id, updated_at = excluded.updated_at`,
    ).run(sessionId, channelId, threadId, this.#now());
  }

  forgetThread(sessionId: string): void {
    this.db.prepare("DELETE FROM threads WHERE session_id = ?").run(sessionId);
  }

  // 今のターンと厳しい設定（スレッドが在る時だけ書ける）
  setTurn(sessionId: string, turnId: string | null, strict: boolean): void {
    this.db.prepare("UPDATE threads SET turn_id = ?, strict = ?, updated_at = ? WHERE session_id = ?").run(turnId, strict ? 1 : 0, this.#now(), sessionId);
  }

  cursor(serverId: string): number | null {
    return (this.db.prepare("SELECT seq FROM cursor WHERE server_id = ?").get(serverId) as { seq: number } | undefined)?.seq ?? null;
  }

  setCursor(serverId: string, seq: number): void {
    this.db.prepare("INSERT INTO cursor (server_id, seq, at) VALUES (?, ?, ?) ON CONFLICT (server_id) DO UPDATE SET seq = excluded.seq, at = excluded.at")
      .run(serverId, seq, this.#now());
  }

  posted(key: string): boolean {
    return this.db.prepare("SELECT 1 FROM posted WHERE key = ?").get(key) !== undefined;
  }

  markPosted(key: string): void {
    this.db.prepare("INSERT OR IGNORE INTO posted (key, at) VALUES (?, ?)").run(key, this.#now());
  }

  // ---- カード（D7） ----

  #cardOf(r: Record<string, unknown> | undefined): CardRow | null {
    if (!r) return null;
    return {
      approvalId: r.approval_id as string, sessionId: r.session_id as string, channelId: r.channel_id as string,
      parts: JSON.parse(r.parts as string) as CardPart[], messageId: (r.message_id as string | null) ?? null, content: r.content as string,
      contentSha256: (r.content_sha256 as string | null) ?? null, inputSha256: r.input_sha256 as string,
      spec: JSON.parse(r.spec as string) as CardSpec, state: r.state as CardState, createdAt: r.created_at as number,
    };
  }

  card(approvalId: string): CardRow | null {
    return this.#cardOf(this.db.prepare("SELECT * FROM cards WHERE approval_id = ?").get(approvalId) as Record<string, unknown> | undefined);
  }

  // 押された投稿のカード（ボタンの付く通の id で）
  cardByMessage(messageId: Snowflake): CardRow | null {
    return this.#cardOf(this.db.prepare("SELECT * FROM cards WHERE message_id = ?").get(messageId) as Record<string, unknown> | undefined);
  }

  // 決まっていないカード（上がり直しで出し切る・書き換える）
  openCards(): CardRow[] {
    return (this.db.prepare("SELECT * FROM cards WHERE state != 'final' ORDER BY created_at").all() as Record<string, unknown>[]).map((r) => this.#cardOf(r)!);
  }

  // 出す前に 1 行を作る。在れば作らない（false。同じ承認に 2 枚目を出さない）
  addCard(c: Omit<CardRow, "messageId" | "content" | "contentSha256" | "state" | "createdAt">): boolean {
    const now = this.#now();
    return this.db.prepare(
      `INSERT OR IGNORE INTO cards (approval_id, session_id, channel_id, parts, input_sha256, spec, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'posting', ?, ?)`,
    ).run(c.approvalId, c.sessionId, c.channelId, JSON.stringify(c.parts), c.inputSha256, JSON.stringify(c.spec), now, now).changes === 1;
  }

  setCardParts(approvalId: string, parts: CardPart[]): void {
    this.db.prepare("UPDATE cards SET parts = ?, updated_at = ? WHERE approval_id = ?").run(JSON.stringify(parts), this.#now(), approvalId);
  }

  // ボタンの付く通を出した（まだ登録の前）
  setCardMessage(approvalId: string, messageId: Snowflake, content: string, contentSha256: string): void {
    this.db.prepare("UPDATE cards SET message_id = ?, content = ?, content_sha256 = ?, updated_at = ? WHERE approval_id = ?")
      .run(messageId, content, contentSha256, this.#now(), approvalId);
  }

  setCardState(approvalId: string, state: CardState, content?: { text: string; sha256: string }): void {
    if (content) {
      this.db.prepare("UPDATE cards SET state = ?, content = ?, content_sha256 = ?, updated_at = ? WHERE approval_id = ?")
        .run(state, content.text, content.sha256, this.#now(), approvalId);
    } else {
      this.db.prepare("UPDATE cards SET state = ?, updated_at = ? WHERE approval_id = ?").run(state, this.#now(), approvalId);
    }
  }
}
