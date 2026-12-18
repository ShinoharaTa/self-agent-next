// 最小の Discord Gateway（docs/design/discord.md §0.4・§8 の D3）。依存なし・Node 24 の組み込みの WebSocket・JSON（圧縮なし）。
// 流れ: GET /gateway/bot で URL → hello → heartbeat（最初は jitter。ack が来ないまま次の番が来たら切って繋ぎ直す）
//   → identify（初回・やり直せない時）か resume（session_id・seq・resume_gateway_url が在る時）→ dispatch を呼び戻しへ。
// op 7 は切って resume。op 9 は d が true なら resume、false なら 1〜5 秒待って identify し直す。
// close の番号: やり直せない物（認証・intents・版・shard の誤り）は止まって誤りを出す。4007・4009 は identify し直し。ほかは resume。
// 繋ぎ直しは指数の待ち（1 秒から倍々・上限 60 秒）。READY か RESUMED で待ちを戻す。
import { Close, INTENTS, Op, type Dispatch, type GatewayPayload, type Hello, type Ready } from "./types.ts";
import { redact } from "./redact.ts";

export const GATEWAY_VERSION = 10;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
// 口から閉じる時の番号。1000・1001 で閉じると Discord は session を消すので、resume したい時は 4000 番台で閉じる
const CLOSE_RESUME = 4900;

// やり直せない close の番号（止まって誤りを出す）
export const FATAL_CLOSE: Record<number, string> = {
  [Close.AuthenticationFailed]: "トークンが違う（4004）",
  [Close.InvalidShard]: "shard の指定が違う（4010）",
  [Close.ShardingRequired]: "shard が要る（4011）",
  [Close.InvalidApiVersion]: "API の版が違う（4012）",
  [Close.InvalidIntents]: "intents が違う（4013）",
  [Close.DisallowedIntents]: "許されていない intents（4014。Developer Portal で MESSAGE CONTENT を点ける）",
};
// session が使えなくなる番号（identify し直し）
const RESET_CLOSE = new Set<number>([Close.InvalidSeq, Close.SessionTimedOut]);

// 繋ぎ直しの待ち（n = 続けて失敗した回数。0 始まり）
export function backoffMs(n: number, base = BACKOFF_BASE_MS, max = BACKOFF_MAX_MS): number {
  return Math.min(max, base * 2 ** Math.min(n, 30));
}

// 止まった訳。fatal は止まって誤りを出す時、stopped は口が止めた時
export type GatewayEnd = { kind: "stopped" } | { kind: "fatal"; code: number; message: string };

// WebSocket の差し替え（テスト）。組み込みの WebSocket と同じ形の要る所だけ
export type WebSocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: any) => void): void;
};

export type GatewayOptions = {
  token: string;
  gatewayUrl: () => Promise<string>;      // GET /gateway/bot の url（Rest.gatewayBot）
  onDispatch: (ev: Dispatch) => void;
  intents?: number;
  log?: (line: string) => void;
  WebSocket?: new (url: string) => WebSocketLike;
  random?: () => number;                  // heartbeat の jitter と op 9 の待ち
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  invalidSessionWaitMs?: (random: number) => number;   // 既定 1〜5 秒
};

type Session = { id: string; resumeUrl: string };

export class Gateway {
  readonly #o: GatewayOptions;
  readonly #log: (line: string) => void;
  readonly #random: () => number;
  #ws: WebSocketLike | null = null;
  #session: Session | null = null;
  #seq: number | null = null;
  #heartbeat: ReturnType<typeof setTimeout> | null = null;
  #acked = true;
  #failures = 0;
  #stopped = false;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #baseUrl: string | null = null;
  readonly #end = Promise.withResolvers<GatewayEnd>();

  constructor(o: GatewayOptions) {
    this.#o = o;
    this.#log = o.log ?? ((l) => console.error(l));
    this.#random = o.random ?? Math.random;
  }

  // 止まるまで（stop か、やり直せない close）
  get ended(): Promise<GatewayEnd> {
    return this.#end.promise;
  }

  get sessionId(): string | null {
    return this.#session?.id ?? null;
  }

  start(): void {
    void this.#connect();
  }

  // 止める。session は捨てる（1000 で閉じる）。閉じ終わるか 1 秒で ended が済む。何度呼んでもよい
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#clearTimers();
    const ws = this.#ws;
    this.#ws = null;
    const done = (): void => this.#end.resolve({ kind: "stopped" });
    if (!ws || ws.readyState >= 2) return done();
    ws.addEventListener("close", done);
    setTimeout(done, 1000).unref();
    try { ws.close(1000, "stop"); } catch { done(); }
  }

  #redact(s: string): string {
    return redact(s, [this.#o.token]);
  }

  #clearTimers(): void {
    if (this.#heartbeat) clearTimeout(this.#heartbeat);
    if (this.#retry) clearTimeout(this.#retry);
    this.#heartbeat = null;
    this.#retry = null;
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let url: string;
    try {
      if (this.#session) url = this.#session.resumeUrl;
      else url = this.#baseUrl ??= await this.#o.gatewayUrl();
    } catch (e) {
      this.#log(this.#redact(`Gateway: URL を取れない: ${e instanceof Error ? e.message : String(e)}`));
      this.#baseUrl = null;
      return this.#scheduleReconnect();
    }
    if (this.#stopped) return;
    const full = `${url.replace(/\/?$/, "/")}?v=${GATEWAY_VERSION}&encoding=json`;
    const Ctor = this.#o.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string) => WebSocketLike);
    let ws: WebSocketLike;
    try {
      ws = new Ctor(full);
    } catch (e) {
      this.#log(this.#redact(`Gateway: 繋げない: ${e instanceof Error ? e.message : String(e)}`));
      return this.#scheduleReconnect();
    }
    this.#ws = ws;
    this.#acked = true;
    ws.addEventListener("message", (ev: { data: unknown }) => {
      if (this.#ws !== ws) return;
      let p: GatewayPayload;
      try {
        p = JSON.parse(String(ev.data)) as GatewayPayload;
      } catch {
        this.#log("Gateway: JSON でない frame を捨てた");
        return;
      }
      this.#onPayload(ws, p);
    });
    ws.addEventListener("close", (ev: { code: number; reason?: string }) => {
      if (this.#ws !== ws) return;   // 口が閉じた古い接続
      this.#ws = null;
      this.#onClose(ev.code, ev.reason ?? "");
    });
    ws.addEventListener("error", () => {
      // close が続いて来る。ここでは何もしない
    });
  }

  #send(ws: WebSocketLike, p: { op: number; d: unknown }): void {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify(p));
  }

  #onPayload(ws: WebSocketLike, p: GatewayPayload): void {
    if (typeof p.s === "number") this.#seq = p.s;
    switch (p.op) {
      case Op.Hello: {
        const interval = (p.d as Hello).heartbeat_interval;
        this.#startHeartbeat(ws, interval);
        if (this.#session) {
          this.#send(ws, { op: Op.Resume, d: { token: this.#o.token, session_id: this.#session.id, seq: this.#seq } });
        } else {
          this.#identify(ws);
        }
        return;
      }
      case Op.HeartbeatAck:
        this.#acked = true;
        return;
      case Op.Heartbeat:
        // Discord から頼まれた。すぐ送る（番は変えない）
        this.#send(ws, { op: Op.Heartbeat, d: this.#seq });
        return;
      case Op.Reconnect:
        this.#log("Gateway: op 7（繋ぎ直して）。resume する");
        this.#drop(ws, CLOSE_RESUME);
        this.#reconnectNow();
        return;
      case Op.InvalidSession: {
        const resumable = p.d === true;
        this.#log(`Gateway: op 9（session が無効。${resumable ? "resume する" : "identify し直す"}）`);
        if (!resumable) this.#resetSession();
        this.#drop(ws, CLOSE_RESUME);
        // Discord の勧め: 1〜5 秒待ってから
        const wait = this.#o.invalidSessionWaitMs ? this.#o.invalidSessionWaitMs(this.#random()) : 1000 + Math.floor(this.#random() * 4000);
        this.#retry = setTimeout(() => { this.#retry = null; void this.#connect(); }, wait);
        return;
      }
      case Op.Dispatch: {
        const t = p.t ?? "";
        if (t === "READY") {
          const r = p.d as Ready;
          this.#session = { id: r.session_id, resumeUrl: r.resume_gateway_url };
          this.#failures = 0;
        } else if (t === "RESUMED") {
          this.#failures = 0;
        }
        try {
          this.#o.onDispatch({ t, d: p.d } as Dispatch);
        } catch (e) {
          this.#log(this.#redact(`Gateway: ${t} の呼び戻しで誤り: ${e instanceof Error ? e.message : String(e)}`));
        }
        return;
      }
      default:
        return;
    }
  }

  #identify(ws: WebSocketLike): void {
    this.#send(ws, {
      op: Op.Identify,
      d: { token: this.#o.token, intents: this.#o.intents ?? INTENTS, properties: { os: process.platform, browser: "self-agent-next", device: "self-agent-next" } },
    });
  }

  #resetSession(): void {
    this.#session = null;
    this.#seq = null;
  }

  #startHeartbeat(ws: WebSocketLike, interval: number): void {
    if (this.#heartbeat) clearTimeout(this.#heartbeat);
    const beat = (): void => {
      if (this.#ws !== ws) return;
      if (!this.#acked) {
        // 前の heartbeat に ack が来ていない = 繋がりが死んでいる。切って resume
        this.#log("Gateway: heartbeat の ack が来ない。切って繋ぎ直す");
        this.#drop(ws, CLOSE_RESUME);
        this.#reconnectNow();
        return;
      }
      this.#acked = false;
      this.#send(ws, { op: Op.Heartbeat, d: this.#seq });
      this.#heartbeat = setTimeout(beat, interval);
    };
    this.#heartbeat = setTimeout(beat, Math.floor(interval * this.#random()));
  }

  // 口の側から切る（呼び戻しの close はもう聞かない）
  #drop(ws: WebSocketLike, code: number): void {
    if (this.#heartbeat) clearTimeout(this.#heartbeat);
    this.#heartbeat = null;
    if (this.#ws === ws) this.#ws = null;
    try { ws.close(code, "reconnect"); } catch { /* もう閉じている */ }
  }

  #reconnectNow(): void {
    if (this.#stopped) return;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = setTimeout(() => { this.#retry = null; void this.#connect(); }, 0);
  }

  #onClose(code: number, reason: string): void {
    if (this.#heartbeat) clearTimeout(this.#heartbeat);
    this.#heartbeat = null;
    if (this.#stopped) return;
    const fatal = FATAL_CLOSE[code];
    if (fatal !== undefined) {
      this.#stopped = true;
      this.#clearTimers();
      const message = this.#redact(`Gateway: やり直せない close: ${fatal}`);
      this.#log(message);
      this.#end.resolve({ kind: "fatal", code, message });
      return;
    }
    if (RESET_CLOSE.has(code)) this.#resetSession();
    this.#log(this.#redact(`Gateway: 切れた（close ${code}${reason ? ` ${reason.slice(0, 80)}` : ""}）。${this.#session ? "resume" : "identify"} で繋ぎ直す`));
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return;
    const ms = backoffMs(this.#failures, this.#o.backoffBaseMs, this.#o.backoffMaxMs);
    this.#failures += 1;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = setTimeout(() => { this.#retry = null; void this.#connect(); }, ms);
  }
}
