// CLI の API の口（docs/design/m1-core.md §4.1・§5.5）。同じ機械の Unix ソケットだけに繋ぐ（段 2・via=cli）。
// 台帳は直に開かない。印（SAN_TURN）が在れば全要求に X-San-Turn を付ける（Server の側でも承認系・設定系を断る）。
// 誤りは {error:{code,message}} を ApiError に、繋げない時は Unreachable にする。
import { request, type IncomingMessage } from "node:http";

export const TURN_HEADER = "X-San-Turn";

// API が返した誤り（4xx・5xx）。message は 1 行で人に見せてよい文（#23 の申し送り）。
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Server が居ない・ソケットが無い。
export class Unreachable extends Error {}

// SSE の 1 件（event・id・data）。
export type Frame = { event: string; id?: string; data: unknown };

export type ClientOptions = { socketPath: string; turn?: string | undefined };

export class Client {
  readonly #o: ClientOptions;
  serverNow = Date.now();   // 最後の応答の X-Server-Now（残り時間を Server の今で数える）

  constructor(o: ClientOptions) {
    this.#o = o;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.#o.turn === undefined ? {} : { [TURN_HEADER]: this.#o.turn }), ...extra };
  }

  #open(method: string, path: string, headers: Record<string, string>, body?: string): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: this.#o.socketPath, method, path, headers, agent: false }, (res) => {
        const now = Number(res.headers["x-server-now"]);
        if (Number.isFinite(now) && now > 0) this.serverNow = now;
        resolve(res);
      });
      req.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT" || e.code === "ECONNREFUSED" || e.code === "ENOTSOCK") reject(new Unreachable("Server に繋げない（動いていないか、ソケットが無い）"));
        else reject(new Unreachable(`Server に繋げない（${e.code ?? e.message}）`));
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  // 1 回の要求。2xx なら本文の JSON（204 は undefined）。DELETE には本文を付けない（#23 の申し送り）。
  async call<T = any>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    const send = body !== undefined && method !== "GET" && method !== "DELETE" ? JSON.stringify(body) : undefined;
    const headers = this.#headers(method === "GET" ? {} : { "Content-Type": "application/json" });
    if (send !== undefined) headers["Content-Length"] = String(Buffer.byteLength(send));
    const res = await this.#open(method, path, headers, send);
    const chunks: Buffer[] = [];
    for await (const c of res) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // JSON でない
    }
    const status = res.statusCode ?? 0;
    if (status >= 200 && status < 300) return json as T;
    const err = json?.error;
    throw new ApiError(status, typeof err?.code === "string" ? err.code : "http_" + status, typeof err?.message === "string" ? err.message : `HTTP ${status}`);
  }

  // SSE（A19）を開き、届いた frame を順に渡す。切れたら（Server が閉じた・signal）返る。開けなければ投げる。
  async events(lastEventId: string | undefined, onFrame: (f: Frame) => void, signal?: AbortSignal): Promise<void> {
    const res = await this.#open("GET", "/api/events", this.#headers(lastEventId === undefined ? {} : { "Last-Event-ID": lastEventId }));
    if (res.statusCode !== 200) {
      res.resume();
      throw new ApiError(res.statusCode ?? 0, "http_" + res.statusCode, `SSE を開けない（HTTP ${res.statusCode}）`);
    }
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        res.destroy();
        resolve();
      };
      if (signal?.aborted) return stop();
      signal?.addEventListener("abort", stop, { once: true });
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const f: Frame = { event: "message", data: undefined };
          let comment = false;
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) comment = true;
            else if (line.startsWith("event: ")) f.event = line.slice(7);
            else if (line.startsWith("id: ")) f.id = line.slice(4);
            else if (line.startsWith("data: ")) {
              try {
                f.data = JSON.parse(line.slice(6));
              } catch {
                f.data = undefined;
              }
            }
          }
          if (!comment) onFrame(f);
        }
      });
      const end = (): void => {
        signal?.removeEventListener("abort", stop);
        resolve();
      };
      res.on("end", end);
      res.on("close", end);
      res.on("error", end);
    });
  }
}
