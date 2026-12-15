// SSE（docs/design/m1-core.md §4.3。GET /api/events。全セッション分を 1 本で）。
// Bus の出来事は id だけなので、聞き手の中では台帳を読まず、次の番（マイクロタスク）で読んでから流す（PR #36 の申し送り）。
// line だけに id:（= seq）を付け、Last-Event-ID より後の行を古い順に REPLAY_MAX 行まで出し直す。超えたら reset。
import type { ServerResponse } from "node:http";
import type { Ctx } from "../core/store.ts";
import type { Bus, BusEvent } from "../ports.ts";

export const PING_MS = 25_000;
export const REPLAY_MAX = 1000;
export const BUFFER_MAX = 2 * 1024 * 1024;   // 読まない受け手の溜まりの上限。超えたら切る（メモリを食い続けない）

// 出来事の id から、流す形を台帳で引く（routes.ts の views）。無ければ undefined（流さない）。
export type HubViews = {
  line(seq: number): object | undefined;
  session(id: string): object | undefined;
  approval(id: string): object | undefined;
  notice(id: string, handled: boolean): object | undefined;
  quota(runtime: string, account: string, window: string): object | undefined;
};

export type HubOptions = { ctx: Ctx; bus: Pick<Bus, "on">; bootId: string; views: HubViews; pingMs?: number; replayMax?: number };

type Client = { res: ServerResponse; lastSeq: number };

function frame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class EventHub {
  readonly #o: HubOptions;
  readonly #clients = new Set<Client>();
  readonly #off: () => void;
  #queue: BusEvent[] = [];
  #ping: (() => void) | null = null;
  #closed = false;

  constructor(o: HubOptions) {
    this.#o = o;
    this.#off = o.bus.on((e) => {
      if (this.#closed || this.#clients.size === 0) return;
      this.#queue.push(e);
      if (this.#queue.length === 1) queueMicrotask(() => this.#flush());
    });
  }

  get size(): number {
    return this.#clients.size;
  }

  // 繋いだ直後: hello → （Last-Event-ID が在れば）続きの行か reset。
  open(res: ServerResponse, lastEventId: string | undefined, headers: Record<string, string>): void {
    if (this.#closed) {
      res.writeHead(503).end();
      return;
    }
    const { ctx, bootId } = this.#o;
    res.writeHead(200, { ...headers, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff" });
    res.socket?.setTimeout(0);
    const max = this.#maxSeq();
    res.write(frame("hello", { server_id: ctx.serverId, boot_id: bootId, line_seq: max, server_now: ctx.clock.now() }));
    const client: Client = { res, lastSeq: max };
    const after = lastEventId !== undefined && /^\d{1,15}$/.test(lastEventId.trim()) ? Number(lastEventId.trim()) : null;
    if (after !== null && after < max) {
      const replayMax = this.#o.replayMax ?? REPLAY_MAX;
      const rows = ctx.db.prepare(
        "SELECT l.seq FROM lines l JOIN sessions s ON s.id = l.session_id WHERE s.server_id = ? AND l.seq > ? AND l.seq <= ? ORDER BY l.seq LIMIT ?",
      ).all(ctx.serverId, after, max, replayMax + 1) as { seq: number }[];
      if (rows.length > replayMax) {
        res.write(frame("reset", {}));
      } else {
        for (const r of rows) {
          const v = this.#o.views.line(r.seq);
          if (v) res.write(frame("line", v, r.seq));
        }
      }
    }
    this.#clients.add(client);
    res.on("close", () => {
      this.#clients.delete(client);
      if (this.#clients.size === 0) this.#stopPing();
    });
    this.#armPing();
  }

  // 全部の SSE を切り、以後は受けない。
  close(): void {
    this.#closed = true;
    this.#off();
    this.#stopPing();
    this.#queue = [];
    for (const c of this.#clients) c.res.end();
    this.#clients.clear();
  }

  #maxSeq(): number {
    const { ctx } = this.#o;
    const r = ctx.db.prepare("SELECT MAX(l.seq) AS seq FROM lines l JOIN sessions s ON s.id = l.session_id WHERE s.server_id = ?").get(ctx.serverId) as { seq: number | null };
    return r.seq ?? 0;
  }

  #flush(): void {
    const events = this.#queue;
    this.#queue = [];
    if (this.#closed || !this.#o.ctx.db.isOpen) return;
    for (const e of events) {
      try {
        this.#send(e);
      } catch (err) {
        console.error(`sse: ${e.type} を流せない: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  #send(e: BusEvent): void {
    const v = this.#o.views;
    if (e.type === "line") {
      const data = v.line(e.seq);
      if (!data) return;
      const text = frame("line", data, e.seq);
      for (const c of [...this.#clients]) {
        if (e.seq <= c.lastSeq) continue;   // 出し直しで送った物
        c.lastSeq = e.seq;
        this.#write(c, text);
      }
      return;
    }
    let text: string | null = null;
    if (e.type === "session") text = this.#frameOf("session", v.session(e.sessionId));
    else if (e.type === "approval") text = this.#frameOf("approval", v.approval(e.approvalId));
    else if (e.type === "notice.created" || e.type === "notice.handled") text = this.#frameOf("notice", v.notice(e.noticeId, e.type === "notice.handled"));
    else if (e.type === "quota") text = this.#frameOf("quota", v.quota(e.runtime, e.account, e.window));
    if (text === null) return;   // turn.ended は session の側で足りる
    for (const c of [...this.#clients]) this.#write(c, text);
  }

  // 溜まりが上限を超えた受け手は切り、外す（ほかの受け手には流し続ける）。
  #write(c: Client, text: string): void {
    c.res.write(text);
    if (c.res.writableLength > BUFFER_MAX) {
      this.#clients.delete(c);
      c.res.destroy();
    }
  }

  #frameOf(event: string, data: object | undefined): string | null {
    return data === undefined ? null : frame(event, data);
  }

  #armPing(): void {
    if (this.#ping || this.#closed) return;
    this.#ping = this.#o.ctx.clock.setTimeout(() => {
      this.#ping = null;
      if (this.#closed || this.#clients.size === 0) return;
      for (const c of [...this.#clients]) this.#write(c, ": ping\n\n");
      this.#armPing();
    }, this.#o.pingMs ?? PING_MS);
  }

  #stopPing(): void {
    this.#ping?.();
    this.#ping = null;
  }
}
