// Server の入口（docs/design/m1-core.md §8・§9）。部品の配線は此処だけ。
// 起動: 設定 → データの置き場の鍵（server.lock）→ DB → QuotaState → ApprovalGate → Webhook（recover より前。中断の知らせを取りこぼさない）→ Sessions →
//   recover（sessions.start）→ 承認の掃除（sweep。recover より後）→ やり直しのタイマー → サインインの見張り → 待ち受け（最後）。
// 終了（SIGTERM・SIGINT で 1 回だけ。起動の途中でも）: 待ち受け（SSE も）→ やり直し → 承認のタイマー → core → Webhook（送り終えるまで待つ）→ 見張り → DB → 鍵。
// ctx と bus は 1 つ作って全部に同じ物を配る。Bus の聞き手の中で同期に台帳へ書かない（各部品がそう作ってある）。
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { ApprovalGate, type GateOptions } from "./approvals/gate.ts";
import { loadConfig, type Config } from "./config.ts";
import { createBus } from "./core/bus.ts";
import { Sessions, type SessionsDeps } from "./core/sessions.ts";
import { createCtx, ensureServer, type Ctx } from "./core/store.ts";
import { openLedger } from "./db/open.ts";
import { clearStaleSocket, HOST, startHttp, type Http, type HttpOptions } from "./http/server.ts";
import type { AppDeps } from "./http/routes.ts";
import { WEB_DIR } from "./http/static.ts";
import { systemClock } from "./lib/clock.ts";
import { newId } from "./lib/id.ts";
import { startSigninWatch, type SigninDeps, type SigninWatch } from "./notify/signin.ts";
import { startWebhook, type Webhook, type WebhookDeps } from "./notify/webhook.ts";
import { SystemdDoors, type Doors } from "./os/doors.ts";
import type { PeerCheck } from "./os/peer.ts";
import { SystemdScopes } from "./os/scope.ts";
import { resolvePaths, type Paths } from "./paths.ts";
import type { Bus, Clock, Scopes } from "./ports.ts";
import { QuotaState, type QuotaRuntime } from "./quota/state.ts";
import { Retrier } from "./quota/retry.ts";
import { ClaudeRuntime } from "./runtime/claude/adapter.ts";
import type { Runtime } from "./runtime/types.ts";

// 動いている Server のコードの根（承認の判定で、ここへの書き込みに危険の印を付ける。#50）
const CODE_DIR = fileURLToPath(new URL("../", import.meta.url));

type Env = Record<string, string | undefined>;

// 部品の作り方。テストは差し替えて順番を記録する・偽の基盤を入れる。
export type Parts = {
  openDb(path: string): DatabaseSync;
  scopes(): Scopes;
  doors(): Doors;
  runtimes(o: { config: Config; scopes: Scopes; env: Env; clock: Clock }): Runtime[];
  quota(ctx: Ctx, runtimes: Record<string, QuotaRuntime>): QuotaState;
  gate(o: GateOptions): ApprovalGate;
  webhook(d: WebhookDeps): Webhook;
  sessions(d: SessionsDeps): Sessions;
  retrier(ctx: Ctx, core: Sessions, bus: Bus): Retrier;
  signin(d: SigninDeps): SigninWatch;
  http(d: AppDeps, o: HttpOptions): Promise<Http>;
};

// 子（基盤）の PATH の先頭に、今の node の在るフォルダを足す（子が nvm.sh を読まずに node・npm を使えるように）。
export function withNodePath(env: Env, execPath: string = process.execPath): Env {
  const bin = dirname(execPath);
  const rest = (env.PATH ?? "").split(delimiter).filter((p) => p !== "" && p !== bin);
  return { ...env, PATH: [bin, ...rest].join(delimiter) };
}

export const realParts: Parts = {
  openDb: (path) => openLedger(path),
  scopes: () => new SystemdScopes(),
  doors: () => new SystemdDoors(),
  runtimes: ({ config, scopes, env }) => [
    new ClaudeRuntime({
      scopes,
      limits: { memoryMax: config.scope.memory_max, tasksMax: config.scope.tasks_max },
      disableHooks: config.claude.disable_hooks,
      envAllow: config.claude.env_allow,
      permissionMode: config.claude.permission_mode,
      parentEnv: withNodePath(env),
    }),
  ],
  quota: (ctx, runtimes) => new QuotaState(ctx, runtimes),
  gate: (o) => new ApprovalGate(o),
  webhook: (d) => startWebhook(d),
  sessions: (d) => new Sessions(d),
  retrier: (ctx, core, bus) => new Retrier(ctx, core, bus),
  signin: (d) => startSigninWatch(d),
  http: (d, o) => startHttp(d, o),
};

export type BootOptions = {
  env?: Env;                 // 既定は process.env（置き場・HOME・子の環境の元）
  parts?: Partial<Parts>;
  clock?: Clock;
  port?: number;             // 設定の port の上書き（テストは 0 = 空きを OS に任せる）
  pingMs?: number;
  peer?: PeerCheck | null;   // ソケットの相手の見分け（既定は OS で決める。src/os/peer.ts）
  webDir?: string;
  signal?: AbortSignal;      // 起動の途中で止める（SIGTERM・SIGINT）。止まったら掴んだ物を放して投げる
};

export type Running = {
  http: Http; ctx: Ctx; bus: Bus; core: Sessions; gate: ApprovalGate; bootId: string; paths: Paths; config: Config;
  close(): Promise<void>;    // 何度呼んでも 1 回だけ走る
};

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "dev";
  } catch {
    return "dev";
  }
}

export const LOCK_NAME = "server.lock";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";   // 在るが別の利用者
  }
}

// データの置き場の鍵（中に PID）。同じ台帳で 2 つ起動しない。在っても PID が死んでいれば取り直す。放す関数を返す。
export function acquireLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, LOCK_NAME);
  const me = String(process.pid);
  for (let i = 0; i < 3; i++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        writeSync(fd, me);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === me) unlinkSync(file);
        } catch {
          // 既に無い
        }
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let pid = NaN;
    try {
      pid = Number(readFileSync(file, "utf8").trim());
    } catch {
      continue;   // 読む前に消えた
    }
    if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error(`別の Server が動いている（PID ${pid}）`);
    try {
      unlinkSync(file);   // 死んだ Server の残り
    } catch {
      // 別の起動が先に消した
    }
  }
  throw new Error("データの置き場の鍵を取れない");
}

// ポートが塞がっていれば投げる（台帳と recover に触る前に。別の Server が動いていれば、その実行中のターンを倒さない）。
async function portFree(port: number): Promise<void> {
  if (port === 0) return;
  await new Promise<void>((resolve, reject) => {
    const s = createServer();
    s.once("error", (e: NodeJS.ErrnoException) => reject(new Error(e.code === "EADDRINUSE" ? `ポート ${port} が塞がっている` : `ポート ${port} を確かめられない（${e.code ?? "?"}）`)));
    s.listen({ port, host: HOST, exclusive: true }, () => s.close(() => resolve()));
  });
}

export async function boot(o: BootOptions = {}): Promise<Running> {
  const env = o.env ?? process.env;
  const make: Parts = { ...realParts, ...o.parts };
  const clock = o.clock ?? systemClock;
  const paths = resolvePaths(env);
  const home = env.HOME || "";
  if (home === "") throw new Error("HOME が無い");
  const config = loadConfig(paths.config, home);
  const port = o.port ?? config.port;
  o.signal?.throwIfAborted();
  // 台帳と recover に触る前に鍵を取る（別の Server が動いていれば、その実行中のターンを倒さない）
  const unlock = acquireLock(paths.dataDir);

  // 止める手順（作った物だけ。作った順の逆ではなく、決まった順で）
  const stops: { http?: Http; retrier?: Retrier; gate?: ApprovalGate; core?: Sessions; hook?: Webhook; watch?: SigninWatch; db?: DatabaseSync } = {};
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => (closing ??= (async () => {
    const step = async (what: string, fn: () => unknown): Promise<void> => {
      try {
        await fn();
      } catch (e) {
        console.error(`終了: ${what} で失敗した: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    if (stops.http) await step("待ち受け", () => stops.http!.close());
    if (stops.retrier) await step("やり直し", () => stops.retrier!.close());
    if (stops.gate) await step("承認", () => stops.gate!.close());
    if (stops.core) await step("core", () => stops.core!.close());
    if (stops.hook) {
      await step("Webhook", () => stops.hook!.stop());
      await step("Webhook", () => stops.hook!.idle());
    }
    if (stops.watch) await step("サインインの見張り", () => stops.watch!.stop());
    if (stops.db) await step("台帳", () => { if (stops.db!.isOpen) stops.db!.close(); });
    unlock();
  })());

  const check = (): void => o.signal?.throwIfAborted();
  try {
    await portFree(port);
    await clearStaleSocket(paths.socket);
    check();
    const db = (stops.db = make.openDb(paths.ledger));
    const bus = createBus();
    const serverId = ensureServer(db, config.server_name, clock.now());
    const ctx = createCtx(db, clock, bus, serverId);
    const bootId = newId("b", clock.now());
    const bootAt = clock.now();
    const scopes = make.scopes();
    const runtimes = make.runtimes({ config, scopes, env, clock });

    const quota = make.quota(ctx, Object.fromEntries(runtimes.map((r) => [r.id, { account: config.accounts[r.id] ?? "", quotaResetTime: r.caps.quotaResetTime }])));
    const ruleEnv = { home, dataDir: paths.dataDir, configDir: dirname(paths.config), socketDir: paths.socketDir, port, codeDir: CODE_DIR };
    const gate = (stops.gate = make.gate({ ctx, env: ruleEnv, timeoutMin: config.approval_timeout_min, discordOwner: config.discord.owner_user_id }));
    stops.hook = make.webhook({ ctx, bus, url: config.webhook_url });
    const core = (stops.core = make.sessions({ ctx, bootId, runtimes, scopes, gate, quota, timezone: config.timezone }));
    await core.start();
    check();
    gate.sweep();
    const retrier = (stops.retrier = make.retrier(ctx, core, bus));
    retrier.start();
    const watch = (stops.watch = make.signin({ ctx, runtimes, serverName: config.server_name, timezone: config.timezone }));

    const http = (stops.http = await make.http({
      ctx, bus, core, gate, config, bootId, bootAt, version: version(), signin: () => watch.status(),
      places: { home, dataDir: paths.dataDir, configDir: dirname(paths.config) }, ruleEnv, webDir: o.webDir ?? WEB_DIR,
      doors: make.doors(),
    }, { port, socketPath: paths.socket, ...(o.pingMs ? { pingMs: o.pingMs } : {}), ...(o.peer !== undefined ? { peer: o.peer } : {}) }));
    check();
    return { http, ctx, bus, core, gate, bootId, paths, config, close };
  } catch (e) {
    await close();
    throw e;
  }
}

// SIGTERM・SIGINT で close を 1 回だけ走らせ、終わったら exit を呼ぶ。
export function onSignals(close: () => Promise<void>, exit: (code: number) => void, proc: Pick<NodeJS.Process, "on"> = process): void {
  let once = false;
  const stop = (): void => {
    if (once) return;
    once = true;
    close().then(() => exit(0), (e: unknown) => {
      console.error(`終了で失敗した: ${e instanceof Error ? e.message : String(e)}`);
      exit(1);
    });
  };
  proc.on("SIGTERM", stop);
  proc.on("SIGINT", stop);
}

async function main(): Promise<void> {
  // シグナルは起動の前に受ける。起動の途中なら止めさせ、掴んだ物（鍵・ソケット・台帳）を放すのを待ってから終わる
  const ac = new AbortController();
  let booting: Promise<Running> | null = null;
  onSignals(async () => {
    ac.abort();
    const running = await booting?.catch(() => null);
    await running?.close();
  }, (code) => process.exit(code));
  booting = boot({ signal: ac.signal });
  try {
    const running = await booting;
    console.log(`self-agent-next: ${HOST}:${running.http.port} とソケットで待ち受けています`);
  } catch (e) {
    if (ac.signal.aborted) return;   // 止める側が exit する
    console.error(`起動できない: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
