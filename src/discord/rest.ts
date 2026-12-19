// 最小の Discord REST（docs/design/discord.md §0.4・§4・§8 の D3）。依存なし・組み込みの fetch（差し替えられる）。
// rate limit: 応答ヘッダ（X-RateLimit-Remaining・Reset-After・Bucket）を bucket ごとに覚え、残りが 0 なら戻るまで待つ。
// 同じ経路の要求は 1 本の待ち行列で順に送る。429 は retry_after（秒）だけ待って送り直す（global なら全部の要求を待たせる）。
// 5xx は冪等な method だけ、待ちを延ばしながら上限まで送り直す（POST は誤りで返す）。待ちの秒が読めなければ 1 秒、60 秒を超える 429 は待たない。トークン・webhook の URL・interaction の token はログにも誤りの文にも出さない（redact）。
import { setTimeout as delay } from "node:timers/promises";
import type {
  ApplicationCommand, Channel, CreateChannelBody, CreateMessageBody, Role, GatewayBot, InteractionResponse, Message, MessageBody, Snowflake, StartThreadBody, Webhook, WebhookBody,
} from "./types.ts";
import { redact } from "./redact.ts";

export const API_BASE = "https://discord.com/api/v10";
export const USER_AGENT = "DiscordBot (https://github.com/ShinoharaTa/self-agent-next, 0.1)";   // 公式の形 DiscordBot (<URL>, <版>)
export const MAX_5XX_RETRIES = 3;      // 5xx の送り直し（4 回目で諦める）
export const MAX_429_RETRIES = 5;      // 429 の送り直し
export const RETRY_BASE_MS = 500;      // 5xx の待ちの元（0.5・1・2 秒）
export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_WAIT_MS = 60_000;     // これより長い 429 は待たずに誤りで返す
const DEFAULT_WAIT_S = 1;              // 待ちの秒が読めない時
// 5xx で送り直してよい（冪等な）method。POST は送り直さない（投稿が 2 つになりうる。呼ぶ側が決める）
const IDEMPOTENT = new Set(["GET", "PATCH", "PUT", "DELETE"]);

// ヘッダ・本文の秒を読む。有限の 0 以上でなければ既定の 1 秒
export function seconds(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_WAIT_S;
}

export type RestOptions = {
  token: string;
  base?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  retryBaseMs?: number;
};

export type RequestOptions = { body?: unknown; query?: Record<string, string | number | boolean | undefined>; auth?: boolean };

// REST の誤り。message は伏せた後の 1 行。route は id を :id に替えた形
export class DiscordHttpError extends Error {
  readonly status: number;
  readonly code: number | undefined;
  readonly route: string;
  readonly retryAfterMs: number | undefined;   // 長すぎて待たなかった 429 の待ち
  constructor(status: number, code: number | undefined, route: string, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.route = route;
    this.retryAfterMs = retryAfterMs;
  }
}

type Bucket = { remaining: number; resetAt: number };

// 道の形: 主な引数（channel・guild・webhook・interaction の id と token）は残し、ほかの id は :id にする（bucket の鍵）。
// 見せる形（誤りの文・ログ）は全部の id と token を伏せる。
export function routeOf(method: string, path: string): { key: string; shown: string } {
  const segs = path.split("?")[0]!.split("/").filter((s) => s !== "");
  const key: string[] = [];
  const shown: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const prev = segs[i - 1];
    const prev2 = segs[i - 2];
    const major = prev === "channels" || prev === "guilds" || prev === "webhooks" || prev === "interactions"
      || prev2 === "webhooks" || prev2 === "interactions";
    const isId = /^\d+$/.test(s) || prev2 === "webhooks" || prev2 === "interactions";
    key.push(major ? s : isId ? ":id" : s);
    shown.push(isId || major ? ":id" : s);
  }
  return { key: `${method} /${key.join("/")}`, shown: `${method} /${shown.join("/")}` };
}

export class Rest {
  readonly #token: string;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #retryBase: number;
  readonly #hashes = new Map<string, string>();     // 経路の鍵 → bucket の hash（X-RateLimit-Bucket）
  readonly #buckets = new Map<string, Bucket>();    // bucket の鍵 → 残りと戻る時刻
  readonly #queues = new Map<string, Promise<unknown>>();   // 経路の鍵 → 前の要求
  #globalUntil = 0;

  constructor(o: RestOptions) {
    this.#token = o.token;
    this.#base = (o.base ?? API_BASE).replace(/\/$/, "");
    this.#fetch = o.fetch ?? fetch;
    this.#sleep = o.sleep ?? ((ms) => delay(ms));
    this.#now = o.now ?? Date.now;
    this.#log = o.log ?? ((l) => console.error(l));
    this.#retryBase = o.retryBaseMs ?? RETRY_BASE_MS;
  }

  #redact(s: string): string {
    return redact(s, [this.#token]);
  }

  #bucketKey(routeKey: string): string {
    const hash = this.#hashes.get(routeKey);
    if (hash === undefined) return routeKey;
    // 同じ hash でも主な引数が違えば別の bucket（経路の鍵の、:id でない数字の並び）
    const majors = routeKey.split(" ")[1]!.split("/").filter((s) => s !== "" && s !== ":id" && !/^[a-z-]+$/.test(s));
    return `${hash}:${majors.join("/")}`;
  }

  // 1 つの要求。同じ経路は前の要求が済んでから
  request<T = unknown>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const route = routeOf(method, path);
    const prev = this.#queues.get(route.key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.#send<T>(method, path, route, o));
    this.#queues.set(route.key, next);
    void next.finally(() => {
      if (this.#queues.get(route.key) === next) this.#queues.delete(route.key);
    }).catch(() => undefined);
    return next;
  }

  async #waitLimits(routeKey: string): Promise<void> {
    for (;;) {
      const now = this.#now();
      if (this.#globalUntil > now) {
        await this.#sleep(this.#globalUntil - now);
        continue;
      }
      const b = this.#buckets.get(this.#bucketKey(routeKey));
      if (b && b.remaining <= 0 && b.resetAt > now) {
        await this.#sleep(b.resetAt - now);
        continue;
      }
      if (b && b.resetAt <= now) this.#buckets.delete(this.#bucketKey(routeKey));
      else if (b) b.remaining -= 1;
      return;
    }
  }

  #learn(routeKey: string, h: Headers): void {
    const hash = h.get("x-ratelimit-bucket");
    if (hash) this.#hashes.set(routeKey, hash);
    const remaining = Number(h.get("x-ratelimit-remaining") ?? NaN);
    const resetAfter = h.get("x-ratelimit-reset-after");
    if (Number.isFinite(remaining) && resetAfter !== null) {
      this.#buckets.set(this.#bucketKey(routeKey), { remaining, resetAt: this.#now() + Math.min(MAX_WAIT_MS, seconds(resetAfter) * 1000) });
    }
  }

  async #send<T>(method: string, path: string, route: { key: string; shown: string }, o: RequestOptions): Promise<T> {
    const qs = Object.entries(o.query ?? {}).filter((e): e is [string, string | number | boolean] => e[1] !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
    const url = `${this.#base}${path}${qs ? `?${qs}` : ""}`;
    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    if (o.auth !== false) headers.Authorization = `Bot ${this.#token}`;
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    let tries5xx = 0;
    let tries429 = 0;
    for (;;) {
      await this.#waitLimits(route.key);
      let res: Response;
      try {
        res = await this.#fetch(url, {
          method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: "error",   // 行き先の差し替えの守り（トークンを別の所へ運ばない）
          ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
        });
      } catch (e) {
        // 送れたか分からないので送り直さない（投稿が 2 つになるのを避ける）
        throw new DiscordHttpError(0, undefined, route.shown, this.#redact(`Discord の REST ${route.shown} に繋げない: ${e instanceof Error ? e.message : String(e)}`));
      }
      this.#learn(route.key, res.headers);
      const text = await res.text();
      let body: any = undefined;
      try { body = text ? JSON.parse(text) : undefined; } catch { /* JSON でない */ }
      if (res.status === 429) {
        const after = seconds(body?.retry_after ?? res.headers.get("retry-after"));
        const global = body?.global === true || res.headers.get("x-ratelimit-global") === "true" || res.headers.get("x-ratelimit-scope") === "global";
        const ms = Math.ceil(after * 1000);
        if (ms > MAX_WAIT_MS) {
          throw new DiscordHttpError(429, body?.code, route.shown, `Discord の REST ${route.shown} が 429。${Math.ceil(ms / 1000)} 秒待てと言うので待たない`, ms);
        }
        if (global) this.#globalUntil = Math.max(this.#globalUntil, this.#now() + ms);
        else this.#buckets.set(this.#bucketKey(route.key), { remaining: 0, resetAt: this.#now() + ms });
        if (++tries429 > MAX_429_RETRIES) throw new DiscordHttpError(429, body?.code, route.shown, `Discord の REST ${route.shown} が 429 を続けて返した`);
        this.#log(`Discord の REST: ${route.shown} が 429${global ? "（global）" : ""}。${ms} ms 待って送り直す`);
        continue;
      }
      if (res.status >= 500) {
        if (!IDEMPOTENT.has(method)) throw new DiscordHttpError(res.status, undefined, route.shown, `Discord の REST ${route.shown} が ${res.status}（POST は送り直さない）`);
        if (++tries5xx > MAX_5XX_RETRIES) throw new DiscordHttpError(res.status, undefined, route.shown, `Discord の REST ${route.shown} が ${res.status} を続けて返した`);
        const ms = this.#retryBase * 2 ** (tries5xx - 1);
        this.#log(`Discord の REST: ${route.shown} が ${res.status}。${ms} ms 待って送り直す（${tries5xx}/${MAX_5XX_RETRIES}）`);
        await this.#sleep(ms);
        continue;
      }
      if (res.status >= 400) {
        const why = typeof body?.message === "string" ? body.message : `HTTP ${res.status}`;
        const code = typeof body?.code === "number" ? body.code : undefined;
        throw new DiscordHttpError(res.status, code, route.shown, this.#redact(`Discord の REST ${route.shown} が ${res.status}${code === undefined ? "" : `（code ${code}）`}: ${why}`));
      }
      return body as T;
    }
  }

  // ---- 使う道 ----

  gatewayBot(): Promise<GatewayBot> {
    return this.request("GET", "/gateway/bot");
  }

  createMessage(channelId: Snowflake, body: CreateMessageBody): Promise<Message> {
    return this.request("POST", `/channels/${channelId}/messages`, { body });
  }

  // channel の投稿（after より後を古い順に。limit は 100 まで）
  channelMessages(channelId: Snowflake, o: { after: Snowflake; limit: number }): Promise<Message[]> {
    return this.request("GET", `/channels/${channelId}/messages`, { query: { after: o.after, limit: o.limit } });
  }

  editMessage(channelId: Snowflake, messageId: Snowflake, body: MessageBody): Promise<Message> {
    return this.request("PATCH", `/channels/${channelId}/messages/${messageId}`, { body });
  }

  // 投稿に付けないスレッド（text channel の中。§1.1）
  startThread(channelId: Snowflake, body: StartThreadBody): Promise<Channel> {
    return this.request("POST", `/channels/${channelId}/threads`, { body });
  }

  createChannel(guildId: Snowflake, body: CreateChannelBody): Promise<Channel> {
    return this.request("POST", `/guilds/${guildId}/channels`, { body });
  }

  // サーバーの channel の一覧（category・text channel。スレッドは入らない）
  guildChannels(guildId: Snowflake): Promise<Channel[]> {
    return this.request("GET", `/guilds/${guildId}/channels`);
  }

  // サーバーの役割の一覧（Bot の管理の役割を tags.bot_id で見分ける）
  guildRoles(guildId: Snowflake): Promise<Role[]> {
    return this.request("GET", `/guilds/${guildId}/roles`);
  }

  // channel の webhook の一覧（Bot が作った物は token が付く）
  channelWebhooks(channelId: Snowflake): Promise<Webhook[]> {
    return this.request("GET", `/channels/${channelId}/webhooks`);
  }

  createWebhook(channelId: Snowflake, body: { name: string }): Promise<Webhook> {
    return this.request("POST", `/channels/${channelId}/webhooks`, { body });
  }

  // webhook の実行。トークンは URL に在るので Bot のトークンは付けない。wait=true で投稿が返る（false は 204）
  executeWebhook(webhookId: Snowflake, webhookToken: string, body: WebhookBody, o: { threadId?: Snowflake; wait?: boolean } = {}): Promise<Message | undefined> {
    return this.request("POST", `/webhooks/${webhookId}/${webhookToken}`, { body, auth: false, query: { wait: o.wait ?? true, thread_id: o.threadId } });
  }

  // interaction への応答（3 秒以内。type 6 など）
  interactionCallback(interactionId: Snowflake, interactionToken: string, body: InteractionResponse): Promise<void> {
    return this.request("POST", `/interactions/${interactionId}/${interactionToken}/callback`, { body, auth: false });
  }

  // guild の slash command（D11。global にしない）。一覧
  guildCommands(applicationId: Snowflake, guildId: Snowflake): Promise<ApplicationCommand[]> {
    return this.request("GET", `/applications/${applicationId}/guilds/${guildId}/commands`);
  }

  // 同じ名前の command が在れば置き換え、無ければ作る（ほかの command には触らない）
  createGuildCommand(applicationId: Snowflake, guildId: Snowflake, body: ApplicationCommand): Promise<ApplicationCommand> {
    return this.request("POST", `/applications/${applicationId}/guilds/${guildId}/commands`, { body });
  }

  // 待たせた応答（type 5）の中身を書く（元の応答の編集。token は 15 分）
  editOriginal(applicationId: Snowflake, interactionToken: string, body: MessageBody): Promise<Message> {
    return this.request("PATCH", `/webhooks/${applicationId}/${interactionToken}/messages/@original`, { body, auth: false });
  }

  // 応答の後の followup（token は 15 分）
  followup(applicationId: Snowflake, interactionToken: string, body: MessageBody): Promise<Message> {
    return this.request("POST", `/webhooks/${applicationId}/${interactionToken}`, { body, auth: false, query: { wait: true } });
  }
}
