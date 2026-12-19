// 毎朝の記録を `#右腕` に出す（docs/design/discord.md §6 の 1・§8 の D11）。数えるのは Server（src/core/daily.ts）。口は出すだけ。
// - Server に POLL_MS ごとと、繋いだ時に訊く（A41）。まだ出していない最後の記録（作ってから STALE_MS の内）が在れば、先に Server に印を付け（A42。
//   2 回出さない側）、Bot の投稿で 1 通（鳴らさない。表は src/core/ring.ts の daily）。印を付けた後に出せなかった時は HOLD_MS まで送り直し、
//   それでも出せなければログに 1 行（CLI の san report で見る）
// - 本文は Server の行を出口の関数に通した物
import { setTimeout as delay } from "node:timers/promises";
import { ApiError } from "../cli/client.ts";
import { outlet } from "../outlet/outlet.ts";
import type { Places } from "./places.ts";
import type { ServerApi } from "./progress.ts";
import { DiscordHttpError, type Rest } from "./rest.ts";
import { ringedFor } from "./ring.ts";
import type { Snowflake } from "./types.ts";

export const POLL_MS = 60_000;
export const STALE_MS = 24 * 60 * 60_000;
export const HOLD_MS = 10 * 60_000;
export const RETRY_BASE_MS = 2_000;
export const RETRY_MAX_MS = 60_000;

type Report = { date: string; lines: string[]; created_at: number; posted_at: number | null };

export type DailyOptions = {
  server: ServerApi;
  rest: Pick<Rest, "createMessage">;
  places: Pick<Places, "hand" | "inGuild">;
  ownerId: Snowflake;
  token: string;
  log: (line: string) => void;
  onDisabled: () => void;
  pollMs?: number;
  retryBaseMs?: number;
  now?: () => number;
};

export class DailyPost {
  readonly #o: DailyOptions;
  readonly #ac = new AbortController();
  #busy = false;
  #stopped = false;

  constructor(o: DailyOptions) {
    this.#o = o;
  }

  stop(): void {
    this.#stopped = true;
    this.#ac.abort();
  }

  // 止めるまで POLL_MS ごとに確かめる
  async run(): Promise<void> {
    while (!this.#stopped) {
      await this.check();
      if (!await this.#sleep(this.#o.pollMs ?? POLL_MS)) return;
    }
  }

  // 1 回確かめる（繋いだ時にも呼ぶ）。重ねない
  async check(): Promise<void> {
    if (this.#busy || this.#stopped) return;
    this.#busy = true;
    try {
      await this.#check();
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") return this.#o.onDisabled();
      // Server に訊けない時は次の回に
    } finally {
      this.#busy = false;
    }
  }

  async #check(): Promise<void> {
    const { server, places } = this.#o;
    const r = (await server.call<{ report: Report | null }>("GET", "/api/reports/daily")).report;
    const now = (this.#o.now ?? Date.now)();
    if (!r || r.posted_at !== null || now - r.created_at > STALE_MS) return;
    const hand = places.hand;
    if (hand === null || !places.inGuild(hand)) return;   // #右腕 がまだ無い（次の回に）
    try {
      await server.call("POST", `/api/reports/daily/${encodeURIComponent(r.date)}/posted`);
    } catch (e) {
      if (e instanceof ApiError && (e.code === "already_posted" || e.code === "not_found")) return;
      throw e;
    }
    const text = outlet(r.lines.join("\n"), { secrets: [this.#o.token] }).text;
    const first = (this.#o.now ?? Date.now)();
    for (let k = 0; !this.#stopped; k++) {
      try {
        await this.#o.rest.createMessage(hand, ringedFor("daily", this.#o.ownerId, text));
        return;
      } catch (e) {
        const retry = e instanceof DiscordHttpError && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!retry || (this.#o.now ?? Date.now)() - first >= HOLD_MS) {
          this.#o.log(`Discord の口: 毎朝の記録を #右腕 に出せない（${e instanceof Error ? e.message : String(e)}）。CLI の san report で見る`);
          return;
        }
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(k, 10)))) return;
      }
    }
  }

  async #sleep(ms: number): Promise<boolean> {
    if (this.#stopped) return false;
    try {
      await delay(ms, undefined, { signal: this.#ac.signal });
    } catch {
      return false;
    }
    return !this.#stopped;
  }
}
