// Discord の口の入口（docs/design/discord.md §1・§6・§8 の D3・D6）。Server とは別の user unit（self-agent-next-discord.service）で動く。
// 口の設定（トークン）を読み → Server のソケットで有効かを見る → Gateway に繋ぎ → 最初の READY で進み具合（D6。progress.ts）と
// カード（D7。cards.ts）と右腕との受け渡し（D9a。hand.ts）と /san（D11。commands.ts。guild の command を登録）と毎朝の記録（D11。daily.ts）を始める。
// 押下（INTERACTION_CREATE のボタン・modal）はカードへ、/san と候補（type 2・4）は commands へ、オーナーの発言（MESSAGE_CREATE）は右腕へ渡す。
// 有効かは Server の status の discord.enabled（D2a）。true の時だけ繋ぐ。無い・false なら繋がずに終わる（§6 の止め手）。
// 進み具合が要る設定（Server の設定の discord.guild_id と owner_user_id。A27）が空なら、進み具合は出さない（Gateway は繋ぐ）。
// 口の DB（対応表・webhook）は Server の置き場の下の discord.sqlite（store.ts）。
// 終わり方（終了コード。unit の RestartPreventExitStatus と組）:
//   0 = 止められた（SIGTERM・SIGINT。Gateway を 1000 で閉じて静かに終わる）
//   1 = 思わぬ誤り（unit が上げ直す）。Server が落ちている間は終わらずに待って訊き直す（unit の StartLimit を使い切らない）
//   2 = やり直せない誤り（設定・トークン・intents・許していない行き先。上げ直しても同じなので上げ直さない）
//   3 = 無効（discord_enabled が true でない。上げ直さない）
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, Client, Unreachable } from "../cli/client.ts";
import { resolvePaths } from "../paths.ts";
import { Cards, ephemeral, REFUSE, type CardsOptions } from "./cards.ts";
import { Commands, SAY } from "./commands.ts";
import { DailyPost, type DailyOptions } from "./daily.ts";
import { Gateway, type WebSocketLike } from "./gateway.ts";
import { HandLink, type HandLinkOptions } from "./hand.ts";
import { Progress, type ProgressOptions } from "./progress.ts";
import { redact } from "./redact.ts";
import { API_BASE, Rest } from "./rest.ts";
import { PortStore, portDbPath } from "./store.ts";
import { CallbackType, InteractionType, type Interaction, type InteractionResponse, type MessageCreate, type Ready } from "./types.ts";

type Env = Record<string, string | undefined>;

export const EXIT = { stopped: 0, retry: 1, fatal: 2, disabled: 3 } as const;

export const SERVER_RETRY_BASE_MS = 1_000;    // Server に訊き直す待ち（倍々・上限 60 秒）
export const SERVER_RETRY_MAX_MS = 60_000;
export const SERVER_WAIT_LOG_MS = 5 * 60_000;  // 待っている事のログは最初と以後 5 分ごと

// API の行き先（SAN_DISCORD_API）。既定以外は 127.0.0.1・localhost の http だけ（偽の Discord。テストの台）
export function apiBaseOf(env: Env): { base: string; local: boolean } {
  const v = env.SAN_DISCORD_API;
  if (!v || v === API_BASE) return { base: API_BASE, local: false };
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error("SAN_DISCORD_API が URL でない");
  }
  if (u.protocol !== "http:" || (u.hostname !== "127.0.0.1" && u.hostname !== "localhost")) {
    throw new Error("SAN_DISCORD_API は http://127.0.0.1 か http://localhost だけ");
  }
  return { base: v, local: true };
}

// Gateway の URL（/gateway/bot の url・resume_gateway_url）の行き先。既定の API なら wss:// で discord.gg かその下位、差し替えなら ws://127.0.0.1 だけ
export function gatewayUrlAllowed(url: string, local: boolean): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (local) return u.protocol === "ws:" && u.hostname === "127.0.0.1";
  return u.protocol === "wss:" && (u.hostname === "discord.gg" || u.hostname.endsWith(".discord.gg"));
}

export type PortSettings = { token: string };

// 口の設定の置き場（§6 の「ID を書かない」: トークンは ~/.config/self-agent-next/discord.json。0600）
export function portSettingsPath(env: Env = process.env): string {
  const home = env.HOME || homedir();
  return resolve(env.SAN_DISCORD_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), "self-agent-next", "discord.json"));
}

// 口の設定を読む。鍵は token だけ（オーナーとサーバーの id は Server の設定。§3.4）。誤りの文に値を出さない
export function loadPortSettings(path: string): PortSettings {
  let text: string;
  try {
    if ((statSync(path).mode & 0o077) !== 0) throw new Error("口の設定が group / other から読めます。chmod 600 で直してください");
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === undefined) throw e;
    throw new Error(`口の設定を読めません: ${code === "ENOENT" ? "ファイルが無い" : `読めない（${code}）`}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("口の設定を読めません: JSON として読めない");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("口の設定が JSON のオブジェクトでない");
  for (const k of Object.keys(raw)) if (k !== "token") throw new Error(`口の設定の ${k} が不正です: 知らない鍵`);
  const token = (raw as { token?: unknown }).token;
  if (typeof token !== "string" || token.trim() === "") throw new Error("口の設定の token が不正です: 空か文字列でない");
  return { token: token.trim() };
}

export type PortOptions = {
  env?: Env;
  log?: (line: string) => void;
  WebSocket?: new (url: string) => WebSocketLike;
  signal?: AbortSignal;          // Server を待っている間に止める
  serverRetryBaseMs?: number;
  serverRetryMaxMs?: number;
  progress?: Partial<Pick<ProgressOptions, "batchMs" | "retryBaseMs" | "sseRetryBaseMs" | "now" | "sleep">>;   // テストの台
  cards?: Partial<Pick<CardsOptions, "retryBaseMs" | "now" | "sleep">>;   // テストの台
  hand?: Partial<Pick<HandLinkOptions, "pollWaitMs" | "retryBaseMs">>;     // テストの台
  daily?: Partial<Pick<DailyOptions, "pollMs" | "retryBaseMs" | "now">>;   // テストの台
};

export type Port = {
  // 終わった時の終了コード
  done: Promise<number>;
  stop(): void;
  cards(): Cards | null;   // テストの台（出し終えるのを待つ）
  commands(): Commands | null;   // テストの台（登録を待つ）
  registered(): Promise<string> | null;   // テストの台（/san の登録の結果）
};

// 口を起こす。終わるまでの道は done（終了コード）で返す
export async function startPort(o: PortOptions = {}): Promise<Port> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((l: string) => console.log(l));
  const end = (code: number): Port => ({ done: Promise.resolve(code), stop() {}, cards: () => null, commands: () => null, registered: () => null });

  let settings: PortSettings;
  let socketPath: string;
  let dataDir: string;
  let api: { base: string; local: boolean };
  try {
    settings = loadPortSettings(portSettingsPath(env));
    ({ socket: socketPath, dataDir } = resolvePaths(env));
    api = apiBaseOf(env);
  } catch (e) {
    log(`Discord の口: 起動できない: ${e instanceof Error ? e.message : String(e)}`);
    return end(EXIT.fatal);
  }
  let store: PortStore | null = null;
  // ログはトークンと webhook の token を伏せる
  const say = (l: string): void => log(redact(l, [settings.token, ...(store?.db.isOpen ? store.hookTokens() : [])]));

  // Server が有効と言う時だけ繋ぐ。Server が落ちている・答えない間は待って訊き直す
  const base = o.serverRetryBaseMs ?? SERVER_RETRY_BASE_MS;
  const max = o.serverRetryMaxMs ?? SERVER_RETRY_MAX_MS;
  let lastWaitLog = -Infinity;
  for (let n = 0; ; n++) {
    if (o.signal?.aborted) return end(EXIT.stopped);
    try {
      const status = await new Client({ socketPath }).call<{ discord?: { enabled?: unknown } }>("GET", "/api/status");
      if (status.discord?.enabled !== true) {
        say("Discord の口: Server で無効（discord.enabled が true でない）なので繋がない。`san discord on` で有効にする");
        return end(EXIT.disabled);
      }
      if (n > 0) say("Discord の口: Server に訊けた。続ける");
      break;
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") {
        say("Discord の口: Server で無効（discord_off）なので繋がない");
        return end(EXIT.disabled);
      }
      if (!(e instanceof Unreachable || e instanceof ApiError)) throw e;
      if (Date.now() - lastWaitLog >= SERVER_WAIT_LOG_MS) {
        lastWaitLog = Date.now();
        say(`Discord の口: Server に訊けない（${e.message}）。待って訊き直す`);
      }
    }
    try {
      await delay(Math.min(max, base * 2 ** Math.min(n, 30)), undefined, o.signal ? { signal: o.signal } : {});
    } catch {
      return end(EXIT.stopped);
    }
  }

  const rest = new Rest({ token: settings.token, base: api.base, log: say });
  const server = new Client({ socketPath });
  const disabled = Promise.withResolvers<number>();
  let progress: Progress | null = null;
  let cards: Cards | null = null;
  let link: HandLink | null = null;
  let commands: Commands | null = null;
  let daily: DailyPost | null = null;
  let registered: Promise<string> | null = null;
  let stopped = false;
  const stopAll = (): void => {
    link?.stop();
    cards?.stop();
    commands?.stop();
    daily?.stop();
    progress?.stop();
  };
  // 最初の READY で進み具合を始める（Bot の id と application の id は READY から。guild とオーナーの id は Server の設定から）
  const startProgress = async (botId: string, applicationId: string | null): Promise<void> => {
    let cfg: { owner_user_id?: unknown; guild_id?: unknown };
    try {
      cfg = await server.call("GET", "/api/discord/config");
    } catch (e) {
      say(`Discord の口: Server の設定を読めないので進み具合を出さない（${e instanceof Error ? e.message : String(e)}）`);
      return;
    }
    const guildId = typeof cfg.guild_id === "string" ? cfg.guild_id : "";
    const ownerId = typeof cfg.owner_user_id === "string" ? cfg.owner_user_id : "";
    if (guildId === "" || ownerId === "") {
      say("Discord の口: Server の設定の discord.guild_id か owner_user_id が空なので、進み具合を出さない");
      return;
    }
    if (stopped) return;
    try {
      store = new PortStore(portDbPath(dataDir));
    } catch (e) {
      say(`Discord の口: 口の DB を開けないので進み具合を出さない（${e instanceof Error ? e.message : String(e)}）`);
      return;
    }
    const onDisabled = (): void => {
      stopAll();
      disabled.resolve(EXIT.disabled);
      gateway.stop();
    };
    const p = new Progress({
      server, rest, store, guildId, ownerId, botId, token: settings.token, log: say,
      onDisabled,
      // 置き場が非公開でない: 進み具合もカードも止める（Gateway は繋いだまま。押下は「今は受けられない」。口を上げ直すと起動の時に確かめ直す）
      onUnsafe: () => {
        cards?.stop();
        link?.stop();
        commands?.stop();
        daily?.stop();
      },
      onApproval: (a) => cards?.onApproval(a),
      onNotice: (n) => cards?.onNotice(n),
      onHello: () => {
        cards?.onHello();
        void daily?.check();
      },
      ...o.progress,
    });
    progress = p;
    cards = new Cards({
      server, rest, store, places: p.places, guildId, ownerId, botId, token: settings.token, log: say,
      strictOf: (turnId) => p.strictOf(turnId),
      onFailed: (a, line) => p.note(a.session_id, a.turn_id, `cardfail:${a.id}`, line),
      onDisabled,
      ...o.cards,
    });
    // 右腕との受け渡し（D9a）: オーナーの発言を右腕へ、右腕の返事を発言の在った場所へ
    link = new HandLink({ server, rest, store, places: p.places, guildId, ownerId, token: settings.token, log: say, onDisabled, ...o.hand });
    link.run().catch((e: unknown) => say(`Discord の口: 右腕の返事の受け取りが止まった: ${e instanceof Error ? e.message : String(e)}`));
    // /san（D11）: guild の command を登録（今の物と同じなら送らない）。application の id は READY から
    commands = new Commands({ server, rest, store, places: p.places, guildId, ownerId, token: settings.token, log: say });
    if (applicationId !== null) registered = commands.register(applicationId);
    else say("Discord の口: READY に application の id が無いので /san を登録しない");
    // 毎朝の記録（D11）: Server が作った物を #右腕 に（鳴らさない）
    daily = new DailyPost({ server, rest, places: p.places, ownerId, token: settings.token, log: say, onDisabled, ...o.daily });
    daily.run().catch((e: unknown) => say(`Discord の口: 毎朝の記録の見張りが止まった: ${e instanceof Error ? e.message : String(e)}`));
    progress.run().catch((e: unknown) => say(`Discord の口: 進み具合が止まった: ${e instanceof Error ? e.message : String(e)}`));
  };
  let readySeen = false;
  const gateway = new Gateway({
    token: settings.token,
    gatewayBot: () => rest.gatewayBot(),
    allowUrl: (url) => gatewayUrlAllowed(url, api.local),
    log: say,
    ...(o.WebSocket ? { WebSocket: o.WebSocket } : {}),
    onDispatch: (ev) => {
      if (ev.t === "READY") {
        const r = ev.d as Ready;
        say(`Discord の口: READY（guild ${r.guilds.length} 個）`);
        if (!readySeen) {
          readySeen = true;
          void startProgress(r.user.id, typeof r.application?.id === "string" ? r.application.id : null);
        }
      } else if (ev.t === "RESUMED") say("Discord の口: RESUMED");
      else if (ev.t === "INTERACTION_CREATE") void onInteraction(ev.d as Interaction);
      else if (ev.t === "MESSAGE_CREATE") void link?.onMessage(ev.d as MessageCreate).catch((e: unknown) => say(`Discord の口: 発言を右腕に渡せない: ${e instanceof Error ? e.message : String(e)}`));
    },
  });
  // 押下: カードが動いていればカードへ。まだ・もう動いていない時は、押した人にだけ「今は受けられない」（3 秒の内に）。
  // /san と候補（type 2・4）は commands へ（まだ・もう動いていない時は断り・空の候補）
  const onInteraction = async (i: Interaction): Promise<void> => {
    if (i.type === InteractionType.ApplicationCommand || i.type === InteractionType.Autocomplete) {
      if (commands && !(cards?.stopped ?? true)) return commands.onInteraction(i);
      const b: InteractionResponse = i.type === InteractionType.Autocomplete ? { type: CallbackType.AutocompleteResult, data: { choices: [] } } : ephemeral(SAY.notReady);
      await rest.interactionCallback(i.id, i.token, b).catch(() => undefined);
      return;
    }
    if (cards && !cards.stopped) return cards.onInteraction(i);
    if (i.type !== InteractionType.MessageComponent && i.type !== InteractionType.ModalSubmit) return;
    await rest.interactionCallback(i.id, i.token, ephemeral(REFUSE.notReady)).catch(() => undefined);
  };
  gateway.start();
  const ended = gateway.ended.then((r) => (r.kind === "stopped" ? EXIT.stopped : EXIT.fatal));
  return {
    done: Promise.race([disabled.promise, ended]).then((code) => {
      stopped = true;
      stopAll();
      store?.close();
      return code;
    }),
    stop: () => {
      stopped = true;
      stopAll();
      gateway.stop();
    },
    cards: () => cards,
    commands: () => commands,
    registered: () => registered,
  };
}

async function main(): Promise<void> {
  let port: Port | null = null;
  let stopping = false;
  const ac = new AbortController();
  const stop = (): void => {
    stopping = true;
    ac.abort();
    port?.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    port = await startPort({ log: (l) => console.error(l), signal: ac.signal });
  } catch (e) {
    console.error(`Discord の口: 思わぬ誤り: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(EXIT.retry);
  }
  if (stopping) port.stop();
  process.exit(await port.done);
}

if (import.meta.main) await main();
