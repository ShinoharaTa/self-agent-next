// 偽の Discord（テストの台。docs/design/discord.md §7 の「偽の Discord で確かめる範囲」）。
// 127.0.0.1 の空きポートで HTTP（REST の /api/v10）と WebSocket（Gateway）を受ける。実物の Discord には繋がない。
// WebSocket の受け側は Node に組み込みが無いので、node:http の upgrade で最小の物をここだけで書く（分けない frame・text・close・ping）。
// Gateway は筋書き（hello・ack を返さない・op 7・op 9・close の番号・resume の成功 / 失敗）を演じ、受けた物を記録する。
// REST は要求を記録し、差し込んだ応答（429・5xx・ヘッダ）を返す。channel・スレッド・webhook は作った物を覚え（一覧・消す）、
// 消した webhook の実行は 404（10015）、消した channel・スレッドへの物は 404（10003）を返す（D6）。
// D7: Bot の投稿を覚え（nonce + enforce_nonce は同じ投稿を返す）、編集を当て、消した投稿の編集は 404（10008）。押下（INTERACTION_CREATE）の
// 中身を作る口（interaction）と、応え（callback）・押した人だけへの返事（followup）の記録を持つ。
// D8: modal の口（開いた modal を見る modals・送信を作る modalSubmit）。
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export type Payload = { op: number; d: any; s?: number | null; t?: string | null };

// 本物の時間で、条件が満たされるまで待つ（上限つき）
export async function until(cond: () => boolean, what = "条件", ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(5);
  }
  throw new Error(`${what} にならない`);
}

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 0xff])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([head, payload]);
}

// Gateway の 1 本の接続（偽の側）
export class FakeConn {
  readonly path: string;
  readonly received: Payload[] = [];
  closedBy: "client" | "server" | null = null;
  clientCloseCode: number | null = null;   // 口が送った close の番号
  readonly at = Date.now();               // 繋いだ時刻
  seq = 0;
  readonly #socket: Socket;
  readonly #gw: FakeGateway;
  #buf = Buffer.alloc(0);

  constructor(socket: Socket, path: string, gw: FakeGateway) {
    this.#socket = socket;
    this.path = path;
    this.#gw = gw;
    socket.on("data", (c: Buffer) => this.#onData(c));
    socket.on("error", () => undefined);
    socket.on("close", () => { this.closedBy ??= "client"; });
  }

  get open(): boolean {
    return this.closedBy === null;
  }

  send(p: Payload): void {
    if (!this.open) return;
    this.#socket.write(frame(1, Buffer.from(JSON.stringify(p))));
  }

  dispatch(t: string, d: unknown): void {
    this.seq += 1;
    this.send({ op: 0, t, s: this.seq, d });
  }

  // 偽の側から close の番号で閉じる
  close(code: number, reason = ""): void {
    if (!this.open) return;
    this.closedBy = "server";
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.#socket.write(frame(8, body));
    setTimeout(() => this.#socket.destroy(), 200).unref();
  }

  // 何も言わずに切る（TCP だけ）
  kill(): void {
    this.closedBy ??= "server";
    this.#socket.destroy();
  }

  #onData(chunk: Buffer): void {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    for (;;) {
      if (this.#buf.length < 2) return;
      const opcode = this.#buf[0]! & 0x0f;
      const masked = (this.#buf[1]! & 0x80) !== 0;
      let len = this.#buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.#buf.length < 4) return;
        len = this.#buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.#buf.length < 10) return;
        len = Number(this.#buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.#buf.length < off + maskLen + len) return;
      const mask = this.#buf.subarray(off, off + maskLen);
      const data = Buffer.from(this.#buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) for (let i = 0; i < data.length; i++) data[i]! ^= mask[i % 4]!;
      this.#buf = this.#buf.subarray(off + maskLen + len);
      if (opcode === 1) {
        const p = JSON.parse(data.toString("utf8")) as Payload;
        this.received.push(p);
        this.#gw.onPayload(this, p);
      } else if (opcode === 8) {
        this.clientCloseCode = data.length >= 2 ? data.readUInt16BE(0) : null;
        if (this.closedBy === null) {
          this.closedBy = "client";
          this.#socket.write(frame(8, data.subarray(0, 2)));
        }
        this.#socket.end();
      } else if (opcode === 9) {
        this.#socket.write(frame(10, data));
      }
    }
  }
}

// Gateway の筋書き
export class FakeGateway {
  heartbeatInterval = 1000;
  ack = true;               // false で heartbeat に ack を返さない
  autoReady = true;         // identify に READY を返す
  identifyInvalid = false;  // identify に op 9（d:false）を返す（identify の嵐を見る）
  hello = true;             // false で繋いでも hello を送らない
  resumeOk = true;          // false で resume に op 9（d:false）を返す
  refuse = 0;               // この数だけ upgrade を断る（繋ぎ直しの待ちを見る）
  readonly conns: FakeConn[] = [];
  readonly refusedAt: number[] = [];
  readonly sessions = new Set<string>();
  #n = 0;
  base = "";                // ws://127.0.0.1:<port>

  onPayload(conn: FakeConn, p: Payload): void {
    if (p.op === 1) {
      if (this.ack) conn.send({ op: 11, d: null });
    } else if (p.op === 2) {
      if (this.identifyInvalid) return conn.send({ op: 9, d: false });
      if (!this.autoReady) return;
      const id = `fake-session-${++this.#n}`;
      this.sessions.add(id);
      conn.dispatch("READY", {
        v: 10, session_id: id, resume_gateway_url: `${this.base}/resume`,
        user: { id: "1", username: "fake-bot", bot: true }, guilds: [{ id: "10", unavailable: true }], application: { id: "777", flags: 0 },
      });
    } else if (p.op === 6) {
      if (this.resumeOk && this.sessions.has(p.d?.session_id)) {
        conn.seq = typeof p.d.seq === "number" ? p.d.seq : 0;
        conn.dispatch("RESUMED", null);
      } else {
        conn.send({ op: 9, d: false });
      }
    }
  }

  // n 本目の接続（0 始まり）が来るまで待つ
  async conn(n: number, ms = 5000): Promise<FakeConn> {
    await until(() => this.conns.length > n, `${n + 1} 本目の接続`, ms);
    return this.conns[n]!;
  }

  // 受けた op を待つ
  async received(conn: FakeConn, op: number, ms = 5000): Promise<Payload> {
    await until(() => conn.received.some((p) => p.op === op), `op ${op} を受ける`, ms);
    return conn.received.find((p) => p.op === op)!;
  }

  upgrade(req: IncomingMessage, socket: Socket): void {
    const path = (req.url ?? "/").split("?")[0]!.replace(/(.)\/$/, "$1");   // 口は URL の末尾に / を足す
    if (this.refuse > 0) {
      this.refuse -= 1;
      this.refusedAt.push(Date.now());
      socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = new FakeConn(socket, path, this);
    this.conns.push(conn);
    if (this.hello) conn.send({ op: 10, d: { heartbeat_interval: this.heartbeatInterval } });
  }
}

export type RestRecord = { method: string; path: string; query: URLSearchParams; headers: IncomingMessage["headers"]; body: any; at: number; status?: number; dup?: boolean };
export type RestReply = { status: number; body?: unknown; headers?: Record<string, string> };
type Rule = { match: (r: RestRecord) => boolean; reply: RestReply | ((r: RestRecord) => RestReply); times: number };

// REST の筋書き
export type FakeChannel = { id: string; type: number; guild_id?: string; name?: string; parent_id?: string | null; permission_overwrites?: unknown[] };
export type FakeHook = { id: string; token: string; channel_id: string; name: string };
export type FakeMessage = { id: string; channel_id: string; content: string; components?: any[]; author: { id: string; username: string; bot?: boolean }; webhook_id?: string; edits: number };

export class FakeRest {
  readonly requests: RestRecord[] = [];
  readonly #rules: Rule[] = [];
  #id = 1000;
  readonly channels = new Map<string, FakeChannel>();   // guild の channel とスレッド
  readonly hooks = new Map<string, FakeHook>();
  roles: { id: string; name?: string; tags?: { bot_id?: string } }[] = [{ id: "7000", name: "fake-bot", tags: { bot_id: "1" } }];   // 役割（Bot の管理の役割）
  readonly gone = new Set<string>();                    // 消した channel・スレッド・webhook の id
  readonly #nonces = new Map<string, unknown>();        // webhook の実行の nonce → 返した投稿（enforce_nonce の時は同じ物を返し、出さない）
  readonly messages = new Map<string, FakeMessage>();   // Bot の投稿（channel の投稿の作成で出た物。編集を当てる）
  readonly #msgNonces = new Map<string, FakeMessage>(); // channel の投稿の nonce → 出した投稿
  appId = "777";                                        // application の id（followup の道 /webhooks/<appId>/<token>）
  readonly commands = new Map<string, any[]>();         // guild の id → 登録した application command（D11 の /san）
  #interaction = 0;

  // /san の command（type 2）・autocomplete（type 4）の INTERACTION_CREATE の d（D11）。options は副コマンドの中の値。dm で guild の外（DM）
  command(o: { user: string; sub: string; options?: { name: string; value: string; focused?: boolean }[]; type?: 2 | 4; guildId?: string; channelId?: string; dm?: boolean; bot?: boolean }): any {
    const n = ++this.#interaction;
    const who = { id: o.user, username: `user-${o.user}`, ...(o.bot ? { bot: true } : {}) };
    return {
      id: String(800000 + n), application_id: this.appId, type: o.type ?? 2, token: `fake-interaction-token-${n}`,
      ...(o.dm ? { user: who } : { guild_id: o.guildId ?? "90004", member: { user: who } }),
      channel_id: o.channelId ?? "20",
      data: { id: "60001", name: "san", type: 1, ...(o.dm ? {} : { guild_id: o.guildId ?? "90004" }), options: [{ type: 1, name: o.sub, options: (o.options ?? []).map((x) => ({ type: 3, ...x })) }] },
    };
  }

  // 応えの後の書き換え（PATCH /webhooks/<appId>/<token>/messages/@original）
  originals(token?: string): RestRecord[] {
    return this.requests.filter((r) => r.method === "PATCH" && /^\/api\/v10\/webhooks\/\w+\/[\w-]+\/messages\/@original$/.test(r.path) && (token === undefined || r.path.split("/")[5] === token));
  }

  // 投稿を消す（Discord の側で消された）
  deleteMessage(id: string): void {
    this.messages.delete(id);
    this.gone.add(id);
  }

  // channel に出した Bot の投稿（作った順）
  channelMessages(channelId?: string): FakeMessage[] {
    return [...this.messages.values()].filter((m) => channelId === undefined || m.channel_id === channelId);
  }

  // 押下（INTERACTION_CREATE の d）を作る。既定はオーナーでない人・ボタン（type 3）
  interaction(o: { message: Pick<FakeMessage, "id" | "channel_id" | "content" | "author"> & { webhook_id?: string }; user: string; customId: string; type?: number; values?: string[]; components?: unknown[]; guildId?: string; channelId?: string }): any {
    const n = ++this.#interaction;
    return {
      id: String(800000 + n), application_id: this.appId, type: o.type ?? 3, token: `fake-interaction-token-${n}`,
      guild_id: o.guildId ?? "90004", channel_id: o.channelId ?? o.message.channel_id,
      member: { user: { id: o.user, username: `user-${o.user}` } },
      message: { id: o.message.id, channel_id: o.message.channel_id, content: o.message.content, author: o.message.author, ...(o.message.webhook_id ? { webhook_id: o.message.webhook_id } : {}) },
      data: { custom_id: o.customId, ...(o.type === 5 ? { components: o.components ?? [] } : { component_type: o.values ? 3 : 2 }), ...(o.values ? { values: o.values } : {}) },
    };
  }

  // modal の送信（INTERACTION_CREATE の d。type 5）を作る（D8）。fields は text input の custom_id → 打った値（1 行に 1 つ）
  modalSubmit(o: { message: Pick<FakeMessage, "id" | "channel_id" | "content" | "author">; user: string; customId: string; fields: Record<string, string>; guildId?: string }): any {
    const components = Object.entries(o.fields).map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value }] }));
    return this.interaction({ message: o.message, user: o.user, customId: o.customId, type: 5, components, ...(o.guildId ? { guildId: o.guildId } : {}) });
  }

  // 開いた modal（callback の type 9 の data）。interaction ごと
  modals(interactionId?: string): any[] {
    return this.callbacks(interactionId).filter((r) => r.body?.type === 9).map((r) => r.body.data);
  }

  // interaction への応え（callback）
  callbacks(interactionId?: string): RestRecord[] {
    return this.requests.filter((r) => r.method === "POST" && /^\/api\/v10\/interactions\/\w+\/[\w-]+\/callback$/.test(r.path) && (interactionId === undefined || r.path.split("/")[4] === interactionId));
  }

  // 押した人だけへの返事（followup）
  followups(): RestRecord[] {
    return this.requests.filter((r) => r.method === "POST" && r.path.startsWith(`/api/v10/webhooks/${this.appId}/`));
  }

  // 作った物を消す（Discord の側で消された）
  remove(id: string): void {
    this.channels.delete(id);
    this.hooks.delete(id);
    for (const h of [...this.hooks.values()]) if (h.channel_id === id) this.hooks.delete(h.id);
    this.gone.add(id);
  }

  // webhook の実行で出た投稿（通った物だけ。thread_id と本文）
  posts(): { webhook: string; thread: string | null; body: any; at: number }[] {
    return this.requests.filter((r) => r.method === "POST" && /^\/api\/v10\/webhooks\/\w+\/[\w-]+$/.test(r.path) && !r.path.startsWith(`/api/v10/webhooks/${this.appId}/`) && (r.status === 200 || r.status === 204) && r.dup !== true)
      .map((r) => ({ webhook: r.path.split("/")[4]!, thread: r.query.get("thread_id"), body: r.body, at: r.at }));
  }
  gatewayUrl = "";
  startLimit = { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 };

  // 当たる要求に、times 回だけ差し込む応答（先に足した物が先）
  on(match: (r: RestRecord) => boolean, reply: Rule["reply"], times = 1): void {
    this.#rules.push({ match, reply, times });
  }

  #nextId(): string {
    return String(++this.#id);
  }

  handle(r: RestRecord): RestReply {
    for (const rule of this.#rules) {
      if (rule.times > 0 && rule.match(r)) {
        rule.times -= 1;
        return typeof rule.reply === "function" ? rule.reply(r) : rule.reply;
      }
    }
    const p = r.path.replace(/^\/api\/v10/, "");
    let m: RegExpExecArray | null;
    // content の上限（UTF-16 の単位で 2000。実物の数え方は試験 1）
    if ((r.method === "POST" || r.method === "PATCH") && typeof r.body?.content === "string" && r.body.content.length > 2000) {
      return { status: 400, body: { code: 50035, message: "Invalid Form Body (content: Must be 2000 or fewer in length.)" } };
    }
    if ((m = /^\/channels\/(\w+)\/messages$/.exec(p)) && r.method === "GET") {
      const after = BigInt(r.query.get("after") ?? "0");
      const limit = Number(r.query.get("limit") ?? "50");
      return { status: 200, body: [...this.messages.values()].filter((x) => x.channel_id === m![1] && BigInt(x.id) > after).sort((x, y) => Number(BigInt(x.id) - BigInt(y.id))).slice(0, limit) };
    }
    if (r.method === "GET" && p === "/gateway/bot") {
      return { status: 200, body: { url: this.gatewayUrl, shards: 1, session_start_limit: this.startLimit } };
    }
    if ((m = /^\/channels\/(\w+)\/messages$/.exec(p)) && r.method === "POST") {
      if (this.gone.has(m[1]!)) return { status: 404, body: { code: 10003, message: "Unknown Channel" } };
      const key = typeof r.body?.nonce === "string" && r.body?.enforce_nonce === true ? `${m[1]}:${r.body.nonce}` : null;
      if (key !== null && this.#msgNonces.has(key)) {
        r.dup = true;
        return { status: 200, body: this.#msgNonces.get(key) };
      }
      const msg: FakeMessage = { id: this.#nextId(), channel_id: m[1]!, content: r.body?.content ?? "", ...(r.body?.components ? { components: r.body.components } : {}), author: { id: "1", username: "fake-bot", bot: true }, edits: 0 };
      this.messages.set(msg.id, msg);
      if (key !== null) this.#msgNonces.set(key, msg);
      return { status: 200, body: msg };
    }
    if ((m = /^\/channels\/(\w+)\/messages\/(\w+)$/.exec(p)) && r.method === "PATCH") {
      if (this.gone.has(m[2]!)) return { status: 404, body: { code: 10008, message: "Unknown Message" } };
      const msg = this.messages.get(m[2]!);
      if (!msg) return { status: 200, body: { id: m[2], channel_id: m[1], content: r.body?.content ?? "", author: { id: "1", username: "fake-bot", bot: true } } };
      if (typeof r.body?.content === "string") msg.content = r.body.content;
      if (r.body?.components !== undefined) msg.components = r.body.components;
      msg.edits += 1;
      return { status: 200, body: msg };
    }
    const unknownChannel: RestReply = { status: 404, body: { code: 10003, message: "Unknown Channel" } };
    if ((m = /^\/channels\/(\w+)\/threads$/.exec(p)) && r.method === "POST") {
      if (this.gone.has(m[1]!)) return unknownChannel;
      const c: FakeChannel = { id: this.#nextId(), type: r.body?.type ?? 11, parent_id: m[1]!, name: r.body?.name };
      this.channels.set(c.id, c);
      return { status: 201, body: c };
    }
    if ((m = /^\/guilds\/(\w+)\/channels$/.exec(p)) && r.method === "POST") {
      const c: FakeChannel = {
        id: this.#nextId(), type: r.body?.type ?? 0, guild_id: m[1]!, name: r.body?.name, parent_id: r.body?.parent_id ?? null,
        ...(r.body?.permission_overwrites ? { permission_overwrites: r.body.permission_overwrites } : {}),
      };
      this.channels.set(c.id, c);
      return { status: 201, body: c };
    }
    if (/^\/guilds\/\w+\/roles$/.test(p) && r.method === "GET") {
      return { status: 200, body: this.roles };
    }
    if ((m = /^\/guilds\/(\w+)\/channels$/.exec(p)) && r.method === "GET") {
      return { status: 200, body: [...this.channels.values()].filter((c) => c.guild_id === m![1] && c.type !== 11 && c.type !== 12) };
    }
    if ((m = /^\/channels\/(\w+)\/webhooks$/.exec(p)) && r.method === "POST") {
      if (this.gone.has(m[1]!)) return unknownChannel;
      const id = this.#nextId();
      const h: FakeHook = { id, token: `fake-webhook-secret-${id}`, channel_id: m[1]!, name: r.body?.name };
      this.hooks.set(id, h);
      return { status: 200, body: h };
    }
    if ((m = /^\/channels\/(\w+)\/webhooks$/.exec(p)) && r.method === "GET") {
      if (this.gone.has(m[1]!)) return unknownChannel;
      return { status: 200, body: [...this.hooks.values()].filter((h) => h.channel_id === m![1]) };
    }
    if ((m = /^\/webhooks\/(\w+)\/([\w-]+)$/.exec(p)) && r.method === "POST" && m[1] === this.appId) {
      return { status: 200, body: { id: this.#nextId(), channel_id: "0", content: r.body?.content ?? "", flags: r.body?.flags, author: { id: "1", username: "fake-bot", bot: true } } };
    }
    if ((m = /^\/webhooks\/(\w+)\/([\w-]+)$/.exec(p)) && r.method === "POST") {
      if (this.gone.has(m[1]!) || (this.hooks.has(m[1]!) && this.hooks.get(m[1]!)!.token !== m[2])) return { status: 404, body: { code: 10015, message: "Unknown Webhook" } };
      const thread = r.query.get("thread_id");
      if (thread !== null && this.gone.has(thread)) return unknownChannel;
      if (r.query.get("wait") !== "true") return { status: 204 };
      const nonce = typeof r.body?.nonce === "string" && r.body?.enforce_nonce === true ? `${m[1]}:${r.body.nonce}` : null;
      if (nonce !== null && this.#nonces.has(nonce)) {
        r.dup = true;
        return { status: 200, body: this.#nonces.get(nonce) };
      }
      const reply = { status: 200, body: { id: this.#nextId(), channel_id: r.query.get("thread_id") ?? "20", content: r.body?.content ?? "", webhook_id: m[1], author: { id: m[1], username: r.body?.username ?? "hook" } } };
      if (nonce !== null) this.#nonces.set(nonce, reply.body);
      return reply;
    }
    if (/^\/interactions\/\w+\/[\w-]+\/callback$/.test(p) && r.method === "POST") return { status: 204 };
    if ((m = /^\/applications\/(\w+)\/guilds\/(\w+)\/commands$/.exec(p)) && r.method === "GET") return { status: 200, body: this.commands.get(m[2]!) ?? [] };
    if ((m = /^\/applications\/(\w+)\/guilds\/(\w+)\/commands$/.exec(p)) && r.method === "POST") {
      const list = (this.commands.get(m[2]!) ?? []).filter((c) => c.name !== r.body?.name);
      const c = { id: this.#nextId(), application_id: m[1], guild_id: m[2], version: this.#nextId(), ...r.body };
      this.commands.set(m[2]!, [...list, c]);
      return { status: 201, body: c };
    }
    if (/^\/webhooks\/\w+\/[\w-]+\/messages\/@original$/.test(p) && r.method === "PATCH") return { status: 200, body: { id: this.#nextId(), channel_id: "0", content: r.body?.content ?? "", author: { id: "1", username: "fake-bot", bot: true } } };
    return { status: 404, body: { code: 0, message: "404: Not Found" } };
  }
}

export class FakeDiscord {
  readonly gw = new FakeGateway();
  readonly rest = new FakeRest();
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  port = 0;

  private constructor() {
    this.#server = createServer((req, res) => void this.#onRequest(req, res));
    this.#server.on("upgrade", (req: IncomingMessage, socket: Socket) => this.gw.upgrade(req, socket));
    this.#server.on("connection", (s: Socket) => {
      this.#sockets.add(s);
      s.on("close", () => this.#sockets.delete(s));
    });
  }

  static async start(): Promise<FakeDiscord> {
    const f = new FakeDiscord();
    await new Promise<void>((resolve) => f.#server.listen(0, "127.0.0.1", resolve));
    const addr = f.#server.address();
    f.port = typeof addr === "object" && addr ? addr.port : 0;
    f.gw.base = `ws://127.0.0.1:${f.port}`;
    f.rest.gatewayUrl = `${f.gw.base}/gateway`;
    return f;
  }

  get apiBase(): string {
    return `http://127.0.0.1:${this.port}/api/v10`;
  }

  async #onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let body: any = undefined;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
    const rec: RestRecord = { method: req.method ?? "GET", path: url.pathname, query: url.searchParams, headers: req.headers, body, at: Date.now() };
    this.rest.requests.push(rec);
    const reply = this.rest.handle(rec);
    rec.status = reply.status;
    const out = reply.body === undefined ? "" : JSON.stringify(reply.body);
    res.writeHead(reply.status, { ...(out ? { "Content-Type": "application/json" } : {}), ...(reply.headers ?? {}) });
    res.end(out);
  }

  async close(): Promise<void> {
    for (const c of this.gw.conns) c.kill();
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }
}
