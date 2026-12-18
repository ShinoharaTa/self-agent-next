// Discord の口の入口（docs/design/discord.md §1・§6・§8 の D3）。Server とは別の user unit（self-agent-next-discord.service）で動く。
// この段は骨組みだけ: 口の設定（トークン）を読み → Server のソケットで有効かを見る → Gateway に繋ぎ → READY をログに出す。
// 会話・カード・進み具合の中身は後の PR（D6・D7・D9a）。
// 有効かは Server の status の discord_enabled（D2a が足す）。true の時だけ繋ぐ。無い・false なら繋がずに終わる（§6 の止め手）。
// 終わり方（終了コード。unit の RestartPreventExitStatus と組）:
//   0 = 止められた（SIGTERM・SIGINT。Gateway を 1000 で閉じて静かに終わる）
//   1 = Server に繋げない・思わぬ誤り（unit が上げ直す）
//   2 = やり直せない誤り（設定・トークン・intents。上げ直しても同じなので上げ直さない）
//   3 = 無効（discord_enabled が true でない。上げ直さない）
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ApiError, Client, Unreachable } from "../cli/client.ts";
import { resolvePaths } from "../paths.ts";
import { Gateway, type WebSocketLike } from "./gateway.ts";
import { redact } from "./redact.ts";
import { API_BASE, Rest } from "./rest.ts";
import type { Ready } from "./types.ts";

type Env = Record<string, string | undefined>;

export const EXIT = { stopped: 0, retry: 1, fatal: 2, disabled: 3 } as const;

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
};

export type Port = {
  // 終わった時の終了コード
  done: Promise<number>;
  stop(): void;
};

// 口を起こす。終わるまでの道は done（終了コード）で返す
export async function startPort(o: PortOptions = {}): Promise<Port> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((l: string) => console.log(l));
  const end = (code: number): Port => ({ done: Promise.resolve(code), stop() {} });

  let settings: PortSettings;
  let socketPath: string;
  try {
    settings = loadPortSettings(portSettingsPath(env));
    socketPath = resolvePaths(env).socket;
  } catch (e) {
    log(`Discord の口: 起動できない: ${e instanceof Error ? e.message : String(e)}`);
    return end(EXIT.fatal);
  }
  const say = (l: string): void => log(redact(l, [settings.token]));

  // Server が有効と言う時だけ繋ぐ
  try {
    const status = await new Client({ socketPath }).call<{ discord_enabled?: unknown }>("GET", "/api/status");
    if (status.discord_enabled !== true) {
      say("Discord の口: Server で無効（discord_enabled が true でない）なので繋がない。`san discord on` で有効にする");
      return end(EXIT.disabled);
    }
  } catch (e) {
    if (e instanceof Unreachable || e instanceof ApiError) {
      say(`Discord の口: Server に訊けない: ${e.message}`);
      return end(EXIT.retry);
    }
    throw e;
  }

  const rest = new Rest({ token: settings.token, base: env.SAN_DISCORD_API || API_BASE, log: say });
  const gateway = new Gateway({
    token: settings.token,
    gatewayUrl: async () => (await rest.gatewayBot()).url,
    log: say,
    ...(o.WebSocket ? { WebSocket: o.WebSocket } : {}),
    onDispatch: (ev) => {
      if (ev.t === "READY") say(`Discord の口: READY（guild ${(ev.d as Ready).guilds.length} 個）`);
      else if (ev.t === "RESUMED") say("Discord の口: RESUMED");
    },
  });
  gateway.start();
  return {
    done: gateway.ended.then((r) => (r.kind === "stopped" ? EXIT.stopped : EXIT.fatal)),
    stop: () => gateway.stop(),
  };
}

async function main(): Promise<void> {
  let port: Port | null = null;
  let stopping = false;
  const stop = (): void => {
    stopping = true;
    port?.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    port = await startPort({ log: (l) => console.error(l) });
  } catch (e) {
    console.error(`Discord の口: 思わぬ誤り: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(EXIT.retry);
  }
  if (stopping) port.stop();
  process.exit(await port.done);
}

if (import.meta.main) await main();
