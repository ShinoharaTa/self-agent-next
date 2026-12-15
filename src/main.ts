// Server の入口（docs/design/m1-core.md §8・§9）。部品の配線は此処だけ。
// 起動: 設定と DB → QuotaState → ApprovalGate → Webhook（recover より前。中断の知らせを取りこぼさない）→ Sessions →
//   recover（sessions.start）→ 承認の掃除（sweep。recover より後）→ やり直しのタイマー → サインインの見張り → 待ち受け（最後）。
// 終了（SIGTERM・SIGINT で 1 回だけ）: 待ち受け（SSE も）→ やり直し → 承認のタイマー → core → Webhook（送り終えるまで待つ）→ 見張り → DB。
// ctx と bus は 1 つ作って全部に同じ物を配る。Bus の聞き手の中で同期に台帳へ書かない（各部品がそう作ってある）。
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname } from "node:path";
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
import { SystemdScopes } from "./os/scope.ts";
import { resolvePaths, type Paths } from "./paths.ts";
import type { Bus, Clock, Scopes } from "./ports.ts";
import { QuotaState, type QuotaRuntime } from "./quota/state.ts";
import { Retrier } from "./quota/retry.ts";
import { ClaudeRuntime } from "./runtime/claude/adapter.ts";
import type { Runtime } from "./runtime/types.ts";

type Env = Record<string, string | undefined>;

// 部品の作り方。テストは差し替えて順番を記録する・偽の基盤を入れる。
export type Parts = {
  openDb(path: string): DatabaseSync;
  scopes(): Scopes;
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
  runtimes: ({ config, scopes, env }) => [
    new ClaudeRuntime({
      scopes,
      limits: { memoryMax: config.scope.memory_max, tasksMax: config.scope.tasks_max },
      disableHooks: config.claude.disable_hooks,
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
  webDir?: string;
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
  await portFree(port);
  await clearStaleSocket(paths.socket);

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
  })());

  try {
    const db = (stops.db = make.openDb(paths.ledger));
    const bus = createBus();
    const serverId = ensureServer(db, config.server_name, clock.now());
    const ctx = createCtx(db, clock, bus, serverId);
    const bootId = newId("b", clock.now());
    const bootAt = clock.now();
    const scopes = make.scopes();
    const runtimes = make.runtimes({ config, scopes, env, clock });

    const quota = make.quota(ctx, Object.fromEntries(runtimes.map((r) => [r.id, { account: config.accounts[r.id] ?? "", quotaResetTime: r.caps.quotaResetTime }])));
    const ruleEnv = { home, dataDir: paths.dataDir, configDir: dirname(paths.config), socketDir: paths.socketDir, port };
    const gate = (stops.gate = make.gate({ ctx, env: ruleEnv, timeoutMin: config.approval_timeout_min }));
    stops.hook = make.webhook({ ctx, bus, url: config.webhook_url });
    const core = (stops.core = make.sessions({ ctx, bootId, runtimes, scopes, gate, quota, timezone: config.timezone }));
    await core.start();
    gate.sweep();
    const retrier = (stops.retrier = make.retrier(ctx, core, bus));
    retrier.start();
    const watch = (stops.watch = make.signin({ ctx, runtimes, serverName: config.server_name, timezone: config.timezone }));

    const http = (stops.http = await make.http({
      ctx, bus, core, gate, config, bootId, bootAt, version: version(), signin: () => watch.status(),
      places: { home, dataDir: paths.dataDir, configDir: dirname(paths.config) }, ruleEnv, webDir: o.webDir ?? WEB_DIR,
    }, { port, socketPath: paths.socket, ...(o.pingMs ? { pingMs: o.pingMs } : {}) }));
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
  let running: Running;
  try {
    running = await boot();
  } catch (e) {
    console.error(`起動できない: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  console.log(`self-agent-next: ${HOST}:${running.http.port} とソケットで待ち受けています`);
  onSignals(running.close, (code) => process.exit(code));
}

if (import.meta.main) await main();
