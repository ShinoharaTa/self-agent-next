// 待ち受け（docs/design/m1-core.md §4.1・§7）。TCP は 127.0.0.1 だけ、もう 1 本は Unix ソケット（0600）。
// TCP: Host の検査 → 段（Tailscale のヘッダ・端末の Cookie）→ 書き込みは Origin と Content-Type。ソケット: 繋げた時点で段 2・via='cli'。
// どちらも印のヘッダ（X-San-Turn）が在れば、承認系・設定系を断る（§5.5 の 5）。ソケットでは、相手の cgroup が基盤の子の scope か、
// 確かめられない時も断る（src/os/peer.ts。Linux だけ）。全応答に X-Server-Now。
// 入口（D2a。docs/design/discord.md §3.4・§6）: ソケットは全部の要求で相手を調べ、口の unit なら via=discord / hand。
// 疑わしい unit・申告（X-San-Via）が合わない → 403。旗 discord_enabled が 0 なら discord・hand は全部 403。右腕は右腕の道具だけ。
// 右腕の起こす・送る・続けるは札（D2b）をハンドラが検べる。
// 要求元が分からない（unknown）ソケットの要求は A1・A3（最小の中身）・A28 の止める側のほかを全部 403。自己診断が broken の間は discord・hand を断る。
// 誤りの本文は {error:{code,message}} で、内部のパス・スタックは出さない（stderr にだけ残す）。
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { dirname } from "node:path";
import { discordEnabled } from "../core/discord-flag.ts";
import { CoreError } from "../core/store.ts";
import { defaultPeerCheck, type PeerCheck, type PeerOrigin } from "../os/peer.ts";
import { allowedOrigins, COOKIE, Devices, hostOk, originOk, ownerOk, OWNER_HEADER, Pairing, parseCookies, TURN_HEADER, type Device } from "./auth.ts";
import { buildRoutes, hubViews, type AppDeps, type Level, type Reply, type Route, type Via } from "./routes.ts";
import { HandRelay } from "./hand-relay.ts";
import { DailyReports } from "../core/daily.ts";
import { HandReports } from "./hand-reports.ts";
import { EventHub } from "./sse.ts";

export const HOST = "127.0.0.1";
export const BODY_MAX = 1024 * 1024;   // 本文の上限（設計に無いので 1MB）
// 入口の申告（口・右腕が付ける。在れば要求元の見分けと一致しなければ 403）。設計に名前が無いので此処で決める
export const VIA_HEADER = "x-san-via";

export type HttpOptions = {
  port: number;                // 0 なら空きを OS に任せる（テスト）
  socketPath: string;
  pingMs?: number;             // SSE の ping（既定 25 秒）
  peer?: PeerCheck | null;     // ソケットの相手の見分け。既定は OS で決める（Linux は本物、ほかは null = 印だけ）。テストは偽を入れる
};

export type Http = {
  port: number;                // 実際に待ち受けたポート
  address: string;             // 実際に待ち受けた TCP のアドレス（127.0.0.1）
  socketPath: string;
  hub: EventHub;
  close(): Promise<void>;      // 待ち受けを閉じ、SSE と繋がりを切り、ソケットのファイルを消す
};

type Kind = "tcp" | "socket";

function send(res: ServerResponse, headers: Record<string, string>, reply: Exclude<Reply, null>): void {
  if (res.headersSent) return;
  const h: Record<string, string> = { ...headers, "X-Content-Type-Options": "nosniff", ...(reply.headers ?? {}) };
  if (reply.raw) {
    res.writeHead(reply.status, { ...h, "Content-Type": reply.raw.type, "Content-Length": String(reply.raw.data.length) });
    res.end(reply.raw.data);
  } else if (reply.body === undefined) {
    res.writeHead(reply.status, { "Cache-Control": "no-store", ...h });
    res.end();
  } else {
    const data = Buffer.from(JSON.stringify(reply.body));
    res.writeHead(reply.status, { "Cache-Control": "no-store", ...h, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(data.length) });
    res.end(data);
  }
}

function fail(status: number, code: string, message: string): Exclude<Reply, null> {
  return { status, body: { error: { code, message } } };
}

// 本文を読む（上限つき）。空なら {}。JSON でなければ 400、オブジェクトでなければ 422。
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > BODY_MAX) throw new CoreError(413, "too_large", `本文は ${BODY_MAX} バイトまで`);
      chunks.push(chunk as Buffer);
    }
  } catch (e) {
    if (e instanceof CoreError) throw e;
    // 本文の途中で相手が切った。答えは届かないが、500 にして stderr に残す物ではない
    throw new CoreError(400, "body_aborted", "本文が途中で切れた");
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new CoreError(400, "invalid_json", "本文が JSON でない");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new CoreError(422, "invalid_body", "本文は JSON のオブジェクト");
  return v as Record<string, unknown>;
}

function isJson(ct: string | undefined): boolean {
  return typeof ct === "string" && ct.split(";")[0]!.trim().toLowerCase() === "application/json";
}

// ソケットのファイルが在れば、生きた相手が居るか確かめる。居れば投げる。繋いで ECONNREFUSED のときだけ（前の残り）消す。
// ソケットでないファイルは消さずに投げる。
export async function clearStaleSocket(path: string): Promise<void> {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  if (!st.isSocket()) throw new Error("ソケットの場所にソケットでないファイルが在る");
  const code = await new Promise<string>((resolve) => {
    const s = connect(path);
    s.once("connect", () => { s.destroy(); resolve("connected"); });
    s.once("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
  });
  if (code === "connected") throw new Error("ソケットに別の Server が居る");
  if (code !== "ECONNREFUSED") throw new Error(`ソケットを確かめられない（${code}）`);
  unlinkSync(path);
}

function listen(server: Server, arg: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once("error", onError);
    server.listen(arg, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

export type PeerState = "ok" | "broken" | "skipped";
const SELF_CHECK_MS = 3000;

// 起動時の自己診断: 自分のソケットに繋ぎ、受けた繋がりの相手を調べる。unknown・時間切れ・投げた → broken。
async function selfCheck(server: Server, path: string, peer: PeerCheck): Promise<PeerState> {
  let onConn: ((s: Socket) => void) | undefined;
  const got = new Promise<Socket>((resolve) => server.once("connection", (onConn = resolve)));
  const c = connect(path);
  c.on("error", () => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    const s = await Promise.race([got, new Promise<null>((r) => (timer = setTimeout(() => r(null), SELF_CHECK_MS)))]);
    if (!s) return "broken";
    return (await peer(s)).kind === "unknown" ? "broken" : "ok";
  } catch {
    return "broken";
  } finally {
    clearTimeout(timer);
    if (onConn) server.off("connection", onConn);
    c.destroy();
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startHttp(deps: AppDeps, o: HttpOptions): Promise<Http> {
  const { ctx } = deps;
  const devices = new Devices(ctx);
  const pairing = new Pairing(ctx.clock);
  const hub = new EventHub({ ctx, bus: deps.bus, bootId: deps.bootId, views: hubViews(ctx, deps.core), ...(o.pingMs ? { pingMs: o.pingMs } : {}) });
  let port = o.port;
  let peerState: PeerState = "skipped";
  const relay = new HandRelay(ctx.clock);   // 口と右腕の受け渡し（D9a）
  const reports = new HandReports({ ctx, bus: deps.bus, sink: relay });   // 右腕への報告の配り（D9b）
  const daily = new DailyReports({ ctx, env: deps.ruleEnv, timezone: deps.config.timezone });   // 毎朝の記録（D11。口が #右腕 に出す）
  const routes = buildRoutes({ ...deps, devices, pairing, hub, relay, port: () => port, peerCheck: () => peerState });
  let origins = allowedOrigins(deps.config.public_origin, port);
  const peer = o.peer === undefined ? defaultPeerCheck() : o.peer;

  async function handle(kind: Kind, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers = { "X-Server-Now": String(ctx.clock.now()) };
    // 本文を読み切らずに答えた時（413・本文を読む前に断った時）は、送り終えたら繋がりを閉じる
    const finish = (reply: Exclude<Reply, null>): void => {
      if (!req.complete && !res.headersSent) res.setHeader("Connection", "close");
      send(res, headers, reply);
    };
    try {
      const reply = await dispatch(kind, req, res, headers);
      if (reply) finish(reply);
    } catch (e) {
      if (e instanceof CoreError) {
        finish(fail(e.status, e.code, e.message));
      } else {
        console.error(`http: ${req.method} の処理で失敗した: ${e instanceof Error ? e.message : String(e)}`);
        finish(fail(500, "internal", "内部の誤り"));
      }
      if (!res.writableEnded) res.end();
    }
  }

  async function dispatch(kind: Kind, req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): Promise<Reply> {
    const method = req.method ?? "GET";
    if (kind === "tcp" && !hostOk(req.headers.host, origins)) return fail(403, "bad_host", "Host が違う");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      return fail(400, "bad_request", "URL が読めない");
    }
    let route: Route | undefined;
    let params: string[] = [];
    let pathKnown = false;
    for (const r of routes) {
      if (r.only && r.only !== kind) continue;
      const m = r.path.exec(url.pathname);
      if (!m) continue;
      pathKnown = true;
      if (r.method === method) {
        route = r;
        params = m.slice(1);
        break;
      }
    }
    if (!route) return pathKnown ? fail(405, "method_not_allowed", "メソッドが違う") : fail(404, "not_found", "無い");

    // 段
    let level: Level = 2;
    let device: Device | null = null;
    if (kind === "tcp") {
      level = 0;
      if (ownerOk(req.headers[OWNER_HEADER], deps.config.owner_login)) {
        level = 1;
        device = devices.authenticate(parseCookies(req.headers.cookie).get(COOKIE));
        if (device) level = 2;
      }
      if (route.level >= 1 && level === 0) return fail(403, "owner_required", "オーナーの要求でない");
      if (method !== "GET" && method !== "HEAD") {
        if (!originOk(req.headers.origin, origins)) return fail(403, "bad_origin", "Origin が違う");
        if (!isJson(req.headers["content-type"])) return fail(415, "unsupported_media_type", "Content-Type は application/json");
      }
      if (route.level === 2 && level < 2) return fail(403, "device_required", "組にした端末の Cookie が要る");
    }
    // 印（§5.5 の 5）。鍵が在れば空文字でも印あり
    const turnHeader = req.headers[TURN_HEADER];
    const turn = turnHeader === undefined ? undefined : Array.isArray(turnHeader) ? turnHeader.join(",") : turnHeader;
    // 要求元（#50・D2a）: ソケットは全部の要求で調べる（入口を決める）。A18 は gate が断る（audit に残す）
    let origin: PeerOrigin | undefined;
    if (kind === "socket" && peer) origin = await peer(req.socket);
    if (origin?.kind === "suspect") return fail(403, "origin_suspect", "口の unit を名乗るが確かめられない（名前が前方一致だけ・一時の unit など）");
    // 要求元が分からない: health・status（最小の中身）・discord の切り替え（止める側だけ。ハンドラが見る）のほかは全部断る。
    // A18 は gate が断る（audit に残す）
    if (origin?.kind === "unknown" && !route.unknownOk && route.marked !== "gate") return fail(403, "origin_unknown", "要求元を確かめられなかった（口・右腕・基盤の子でないと分からないので断った）");
    const via: Via = kind === "tcp" ? "web" : origin?.kind === "door" ? origin.via : "cli";
    const declaredRaw = req.headers[VIA_HEADER];
    const declared = declaredRaw === undefined ? undefined : Array.isArray(declaredRaw) ? declaredRaw.join(",") : declaredRaw;
    if (declared !== undefined && declared !== via) return fail(403, "via_mismatch", "申告した入口が要求元と合わない");
    if ((via === "discord" || via === "hand") && !discordEnabled(ctx)) return fail(403, "discord_off", "Discord と右腕は止めてある（san discord on で開ける）");
    if (route.door && via !== "discord") return fail(403, "discord_only", "Discord の口だけが使う");
    // 見分けが壊れている間（起動時の自己診断が broken）は、口・右腕を旗に依らず断る
    if ((via === "discord" || via === "hand") && peerState === "broken") return fail(403, "peer_broken", "要求元の見分けが働いていないので、Discord と右腕は断る");
    if (via === "hand") {
      if (!route.hand) return fail(403, "hand_forbidden", "右腕からは使えない");
      // "grant" の札はハンドラが本文の grant で検べる（src/core/grants.ts）
    } else if (route.hand === "only") {
      return fail(403, "hand_only", "右腕だけが使う");
    }
    if (via === "discord" && route.marked === true) return fail(403, "discord_forbidden", "Discord からは使えない（設定系は CLI で）");
    if (route.marked === true) {
      if (turn !== undefined) return fail(403, "marked_origin", "基盤の子（SAN_TURN の在る所）からは使えない");
      if (origin?.kind === "turn") return fail(403, "marked_origin", "基盤の子（作業セッションの scope の中）からは使えない");
      if (origin?.kind === "unknown" && !route.unknownOk) return fail(403, "origin_unknown", "要求元を確かめられなかった（基盤の子でないと分からないので断った）");
    }

    const body = method === "POST" || method === "PATCH" || method === "DELETE" ? await readBody(req) : {};
    return route.handle({ raw: req, res, via, level, device, turn, origin, query: url.searchParams, body, headers }, params);
  }

  const make = (kind: Kind): Server => createServer({ requestTimeout: 60_000 }, (req, res) => void handle(kind, req, res));

  const tcp = make("tcp");
  const unix = make("socket");
  try {
    await listen(tcp, { port: o.port, host: HOST });
    port = (tcp.address() as AddressInfo).port;
    origins = allowedOrigins(deps.config.public_origin, port);
    mkdirSync(dirname(o.socketPath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(o.socketPath), 0o700);
    await clearStaleSocket(o.socketPath);
    await listen(unix, { path: o.socketPath });
    chmodSync(o.socketPath, 0o600);
    if (peer) {
      peerState = await selfCheck(unix, o.socketPath, peer);
      if (peerState === "broken") console.error("http: 要求元の見分けが働いていない。ソケットの要求は health・status・discord off のほかを断り、Discord と右腕も断る（退き先: deploy/install.md）");
    }
    daily.start();   // 落ちていて時刻を過ぎた時は、ここで 1 回だけ作る
  } catch (e) {
    hub.close();
    reports.close();
    relay.close();
    daily.close();
    await closeServer(tcp);
    await closeServer(unix);
    throw e;
  }

  let closing: Promise<void> | null = null;
  return {
    port,
    address: (tcp.address() as AddressInfo).address,
    socketPath: o.socketPath,
    hub,
    close() {
      closing ??= (async () => {
        hub.close();
        reports.close();
        relay.close();
        daily.close();
        await Promise.all([closeServer(tcp), closeServer(unix)]);
        try {
          unlinkSync(o.socketPath);
        } catch {
          // 既に無い
        }
      })();
      return closing;
    },
  };
}
