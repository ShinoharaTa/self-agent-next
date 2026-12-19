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

export class PortStore {
  readonly db: DatabaseSync;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    this.db = openLedger(path, { dir: PORT_MIGRATIONS, now });
    this.#now = now;
    this.db.prepare("DELETE FROM posted WHERE at < ?").run(now() - POSTED_KEEP_MS);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  place(key: string): Snowflake | null {
    return (this.db.prepare("SELECT channel_id FROM places WHERE key = ?").get(key) as { channel_id: string } | undefined)?.channel_id ?? null;
  }

  setPlace(key: string, channelId: Snowflake): void {
    this.db.prepare("INSERT INTO places (key, channel_id) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET channel_id = excluded.channel_id").run(key, channelId);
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
}
