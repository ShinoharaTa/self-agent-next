// http のテストの台: 一時の置き場に設定を書き、main.ts の boot で Server を組んで、空きポート（127.0.0.1）と一時のソケットで待ち受ける。
// 基盤は偽（FakeRuntime を claude の名前で包む）、scope と口の unit も偽。本物の claude・systemd は起こさない。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { systemClock } from "../../src/lib/clock.ts";
import type { DoorStop, Doors } from "../../src/os/doors.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import { boot, type BootOptions, type Parts, type Running } from "../../src/main.ts";
import type { Clock } from "../../src/ports.ts";
import { FakeRuntime, type FakeScript } from "../../src/runtime/fake.ts";
import type { Runtime } from "../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { FakeScopes } from "../helpers/harness.ts";
import { makeTmpDir, type TmpDir } from "../helpers/tmp-db.ts";

export const OWNER = "owner-login";
export const PUBLIC_ORIGIN = "https://san.example:9445";

// FakeRuntime を claude の名前で見せる（A7 で登録したプロジェクトは runtime=claude になるため）
export function asClaude(fake: FakeRuntime): Runtime {
  return {
    id: "claude", caps: fake.caps,
    probe: () => fake.probe(), fingerprint: (s) => fake.fingerprint(s), run: (s) => fake.run(s),
    answer: (t, a) => fake.answer(t, a), cancel: (t) => fake.cancel(t),
  };
}

// 要求ごとの相手を、テストのヘッダ X-Test-As（hand / discord）で決める偽（同時に待つ右腕と口を分けるため。D9a）。
// Server が peer を呼ぶ時、その要求の応答はもう socket に付いている（_httpMessage.req）。ほかは外から
export async function peerByHeader(sock: Socket): Promise<PeerOrigin> {
  const as = (sock as unknown as { _httpMessage?: { req?: { headers?: Record<string, unknown> } } })._httpMessage?.req?.headers?.["x-test-as"];
  if (as === "hand") return { kind: "door", via: "hand", unit: "self-agent-next-hand.service" };
  if (as === "discord") return { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
  return { kind: "outside" };
}

export type Res = { status: number; headers: IncomingHttpHeaders; text: string; json: any };

export type CallOpts = {
  via?: "tcp" | "socket";
  body?: unknown;          // オブジェクトは JSON に。文字列はそのまま
  headers?: Record<string, string | undefined>;   // undefined で既定のヘッダを消す
  owner?: boolean;         // Tailscale のヘッダ（既定 true）
  cookie?: string | null;  // san_device の値（既定は app.cookie）
};

// 口の unit の偽（san discord off で呼ばれた回数を数える）。
export class FakeDoors implements Doors {
  calls = 0;
  result: DoorStop = { stopped: [], failed: [] };
  async stop(): Promise<DoorStop> {
    this.calls++;
    return this.result;
  }
}

export type App = {
  tmp: TmpDir; running: Running; clock: Clock; fake: FakeRuntime; scopes: FakeScopes; doors: FakeDoors; env: Record<string, string>;
  port: number; sock: string; workDir: string;
  cookie: string | null;
  call(method: string, path: string, o?: CallOpts): Promise<Res>;
  pair(label?: string): Promise<string>;   // ソケットで合言葉を出し、TCP で組にして Cookie の値を返す（app.cookie にも入れる）
  project(name?: string, policy?: unknown): Promise<{ id: string; path: string }>;
  close(): Promise<void>;
};

export type AppOptions = { clock?: Clock | "real"; parts?: Partial<Parts>; config?: Record<string, unknown>; boot?: Partial<BootOptions> };

export function writeConfig(tmp: TmpDir, extra: Record<string, unknown> = {}): string {
  const dir = join(tmp.dir, "config");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ server_name: "test", owner_login: OWNER, public_origin: PUBLIC_ORIGIN, timezone: "Asia/Tokyo", ...extra }));
  chmodSync(file, 0o600);
  return file;
}

export function envFor(tmp: TmpDir, config: string): Record<string, string> {
  const home = join(tmp.dir, "home");
  mkdirSync(home, { recursive: true });
  return { HOME: home, SAN_DATA_DIR: join(tmp.dir, "data"), SAN_CONFIG: config, XDG_RUNTIME_DIR: join(tmp.dir, "run"), PATH: "/usr/bin:/bin" };
}

export function rawCall(o: { port?: number; socketPath?: string; method: string; path: string; headers: Record<string, string>; body?: string }): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ ...(o.socketPath ? { socketPath: o.socketPath } : { host: "127.0.0.1", port: o.port }), method: o.method, path: o.path, headers: o.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = undefined;
        try { json = text ? JSON.parse(text) : undefined; } catch { /* JSON でない */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

export async function startApp(script: FakeScript, opts: AppOptions = {}): Promise<App> {
  const tmp = makeTmpDir();
  const config = writeConfig(tmp, opts.config);
  const env = envFor(tmp, config);
  const clock: Clock = opts.clock === "real" ? systemClock : (opts.clock ?? createFakeClock(Date.UTC(2026, 11, 15, 7, 40)));
  const fake = new FakeRuntime(script, clock);
  const scopes = new FakeScopes();
  const doors = new FakeDoors();
  const webDir = join(tmp.dir, "web");
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>仮</title>");
  writeFileSync(join(webDir, "app.js"), "console.log(1);");
  let running: Running;
  try {
    running = await boot({
      env, clock, port: 0, webDir, peer: async () => ({ kind: "outside" }),   // 既定は外から（実行する機械の cgroup に依らない）。boot で差し替える
      parts: { scopes: () => scopes, doors: () => doors, runtimes: () => [asClaude(fake)], ...opts.parts },
      ...opts.boot,
    });
  } catch (e) {
    tmp.cleanup();
    throw e;
  }
  const port = running.http.port;
  const workDir = join(tmp.dir, "work");
  mkdirSync(workDir, { recursive: true });
  const app: App = {
    tmp, running, clock, fake, scopes, doors, env, port, sock: running.paths.socket, workDir, cookie: null,
    async call(method, path, o = {}) {
      const via = o.via ?? "tcp";
      const h: Record<string, string | undefined> = {};
      if (via === "tcp") {
        if (o.owner !== false) h["Tailscale-User-Login"] = OWNER;
        const cookie = o.cookie === undefined ? app.cookie : o.cookie;
        if (cookie) h.Cookie = `san_device=${cookie}`;
        if (method !== "GET") h.Origin = `http://127.0.0.1:${port}`;
      }
      if (method !== "GET") h["Content-Type"] = "application/json";
      Object.assign(h, o.headers ?? {});
      const headers = Object.fromEntries(Object.entries(h).filter((e): e is [string, string] => e[1] !== undefined));
      const body = o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
      const res = await rawCall({ ...(via === "tcp" ? { port } : { socketPath: running.paths.socket }), method, path, headers, ...(body === undefined ? {} : { body }) });
      // 全応答に X-Server-Now（§4.2）。どのテストの応答でも確かめる
      if (!/^\d+$/.test(String(res.headers["x-server-now"]))) throw new Error(`X-Server-Now が無い: ${method} ${path} ${res.status}`);
      return res;
    },
    async pair(label = "phone") {
      const code = (await app.call("POST", "/api/devices/pair-code", { via: "socket" })).json.code as string;
      const r = await app.call("POST", "/api/devices/pair", { body: { code, label }, cookie: null });
      if (r.status !== 204) throw new Error(`組にできない: ${r.status} ${r.text}`);
      const m = /san_device=([^;]+)/.exec(String(r.headers["set-cookie"]?.[0]));
      app.cookie = m![1]!;
      return app.cookie;
    },
    async project(name = "proj", policy) {
      const dir = join(workDir, name);
      mkdirSync(dir, { recursive: true });
      const r = await app.call("POST", "/api/projects", { via: "socket", body: { name, path: dir, ...(policy === undefined ? {} : { policy }) } });
      if (r.status !== 200) throw new Error(`登録できない: ${r.status} ${r.text}`);
      return { id: r.json.id, path: r.json.path };
    },
    async close() {
      await running.close();
      tmp.cleanup();
    },
  };
  return app;
}

export function fakeClockOf(app: App): FakeClock {
  return app.clock as FakeClock;
}

// 本物の時間で、条件が満たされるまで待つ（上限つき）。
export async function until(cond: () => boolean | Promise<boolean>, what = "条件", ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(10);
  }
  throw new Error(`${what} にならない`);
}

// SSE の受け手。届いた frame を順に溜める。
export type Frame = { event: string; id?: string; data: any; comment?: string };
export type Sse = { frames: Frame[]; status: number; close(): void; ended: Promise<void> };

export function openSse(app: App, o: { lastEventId?: string; via?: "tcp" | "socket" } = {}): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const via = o.via ?? "tcp";
    const headers: Record<string, string> = {};
    if (via === "tcp") {
      headers["Tailscale-User-Login"] = OWNER;
      if (app.cookie) headers.Cookie = `san_device=${app.cookie}`;
    }
    if (o.lastEventId !== undefined) headers["Last-Event-ID"] = o.lastEventId;
    const req = request({ ...(via === "tcp" ? { host: "127.0.0.1", port: app.port } : { socketPath: app.sock }), method: "GET", path: "/api/events", headers, agent: false }, (res) => {
      const frames: Frame[] = [];
      let buf = "";
      const { promise: ended, resolve: end } = Promise.withResolvers<void>();
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const f: Frame = { event: "message", data: undefined };
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) f.comment = line.slice(1).trim();
            else if (line.startsWith("event: ")) f.event = line.slice(7);
            else if (line.startsWith("id: ")) f.id = line.slice(4);
            else if (line.startsWith("data: ")) f.data = JSON.parse(line.slice(6));
          }
          if (f.comment !== undefined) f.event = "comment";
          frames.push(f);
        }
      });
      res.on("end", () => end());
      res.on("close", () => end());
      if (!/^\d+$/.test(String(res.headers["x-server-now"]))) reject(new Error("SSE に X-Server-Now が無い"));
      resolve({ frames, status: res.statusCode ?? 0, close: () => req.destroy(), ended });
    });
    req.on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") reject(e); });
    req.end();
  });
}
