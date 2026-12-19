// CLI `san` の入口（docs/design/m1-core.md §8 の副コマンド）。同じ機械の Unix ソケットで API だけを使う。
// 終了コード: 0 成功・1 失敗（Server が居ない・API の誤り）・2 使い方・3 印の在る所・基盤の子・確かめられない要求元からの拒否。
// 印（§5.5 の 5）: 環境に SAN_TURN の鍵が在れば（空文字でも）、承認系・設定系は Server に届く前に 3 で断る。
// ほかの命令は X-San-Turn を付けて送る（Server の側でも断る）。
// 名前は承認の self 型（src/approvals/rules.ts）が当てている（san・san.ts・bin/san・cli/san.ts）。変えるなら rules.ts も合わせる。
import { resolvePaths } from "../paths.ts";
import { Aborted, ApiError, Client, Unreachable } from "./client.ts";
import { approval, approve, answer, deny } from "./commands/approval.ts";
import { clip, NotFound, UsageError, type Cmd, type Io } from "./commands/common.ts";
import { device } from "./commands/device.ts";
import { discord } from "./commands/discord.ts";
import { pin, readHidden } from "./commands/pin.ts";
import { ack, inbox } from "./commands/inbox.ts";
import { project } from "./commands/project.ts";
import { read } from "./commands/read.ts";
import { report } from "./commands/report.ts";
import { cont, retry, send, session, stop } from "./commands/session.ts";
import { cacheCheck, status } from "./commands/status.ts";

type Env = Record<string, string | undefined>;

export const EXIT = { ok: 0, fail: 1, usage: 2, marked: 3, interrupted: 130 } as const;

const COMMANDS: Record<string, (c: Cmd, args: string[]) => Promise<void>> = {
  status, inbox, ack, project, session, send, read, stop, continue: cont, retry, approval, approve, deny, answer, device, discord, pin, report, "cache-check": cacheCheck,
};

export const USAGE = [
  "使い方: san <命令> [--json]",
  "  status | inbox | ack <notice>",
  "  project list|add <name> <path>",
  "    |set <name> --policy <json>",
  "  session list|new <project> [-m 文]",
  "    |show <id>",
  "  send <session> <文>",
  "  read <session> [--follow]",
  "  stop|continue <session>",
  "  retry cancel <session>",
  "  approval show <id>",
  "  approve <id> [--danger]",
  "  deny <id> [-m 理由]",
  "  answer <id> <答え…>",
  "  device pair|list|revoke <id>",
  "  discord off|on",
  "  pin set|clear|status|unlock",
  "  report [--date YYYY-MM-DD]",
  "  cache-check",
  "- で始まる値は --message=-x の形で",
].join("\n");

// 印の在る所から使えない命令（承認系・設定系。§5.5 の 5）。
export function isMarkedCommand(name: string, args: string[]): boolean {
  if (name === "approve" || name === "deny" || name === "answer" || name === "device" || name === "discord" || name === "pin") return true;
  return name === "project" && (args[0] === "add" || args[0] === "set");
}

export type RunOptions = {
  env?: Env;
  io?: Io;
  isTTY?: boolean;
  signal?: AbortSignal;
  socketPath?: string;   // 既定は resolvePaths(env).socket
  retryMs?: number;      // read --follow の繋ぎ直しの最初の間（既定 1 秒。失敗のたびに倍、5 回まで）
  timeoutMs?: number;    // 通常の要求の時間切れ（既定 30 秒）
  columns?: number;      // 折り返す幅（TTY の桁数。既定 0 = 折り返さない）
  readSecret?: (prompt: string) => Promise<string>;   // 端末から字を出さずに読む（san pin set。無ければ set は使い方の誤り）
};

export async function run(argv: string[], o: RunOptions = {}): Promise<number> {
  const env = o.env ?? process.env;
  const io = o.io ?? { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n") };

  // 命令の前の大域のオプション（--json・--help）
  let json = false;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") {
      io.out(USAGE);
      return EXIT.ok;
    } else break;
  }
  const name = argv[i];
  const args = argv.slice(i + 1);
  if (name === "help") {
    io.out(USAGE);
    return EXIT.ok;
  }
  if (name === undefined) {
    fail(io, json, "usage", USAGE, false);
    return EXIT.usage;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) {
    fail(io, json, "usage", `知らない命令 ${clip(name, 30)}\n${USAGE}`, false);
    return EXIT.usage;
  }
  const dd = args.indexOf("--");
  if ((dd < 0 ? args : args.slice(0, dd)).includes("--json")) json = true;

  // 印: 鍵が在れば空文字でも。Server に繋ぐ前に断る
  const marked = Object.hasOwn(env, "SAN_TURN") && env.SAN_TURN !== undefined;
  if (marked && isMarkedCommand(name, args)) {
    fail(io, json, "marked_origin", "基盤の子（SAN_TURN の在る所）からは使えない");
    return EXIT.marked;
  }

  let socketPath = o.socketPath;
  if (socketPath === undefined) {
    try {
      socketPath = resolvePaths(env).socket;
    } catch (e) {
      fail(io, json, "no_socket", e instanceof Error ? e.message : String(e));
      return EXIT.fail;
    }
  }
  const signal = o.signal ?? new AbortController().signal;
  const client = new Client({ socketPath, signal, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}), ...(marked ? { turn: env.SAN_TURN } : {}) });
  const color = !json && (o.isTTY ?? false) && !env.NO_COLOR;
  const cmd: Cmd = { client, io, json, color, signal, retryMs: o.retryMs ?? 1000, width: o.columns ?? 0, ...(o.readSecret ? { readSecret: o.readSecret } : {}) };
  try {
    await command(cmd, args);
    return EXIT.ok;
  } catch (e) {
    if (e instanceof UsageError) {
      fail(io, json, "usage", e.message, false);
      return EXIT.usage;
    }
    if (e instanceof Aborted || signal.aborted) return EXIT.interrupted;   // SIGINT: 静かに
    if (e instanceof ApiError) {
      const hint = e.code === "confirm_required" ? "（危険の印: --danger を付けて承認する）" : "";
      fail(io, json, e.code, `${e.message}${hint}`);
      return e.code === "marked_origin" || e.code === "origin_unknown" ? EXIT.marked : EXIT.fail;
    }
    if (e instanceof Unreachable) {
      fail(io, json, "unreachable", e.message);
      return EXIT.fail;
    }
    if (e instanceof NotFound) {
      fail(io, json, "not_found", e.message);
      return EXIT.fail;
    }
    throw e;
  }
}

// 誤りは stderr に（--json なら {error:{code,message}} の 1 行）。stdout には出さない。使い方の誤りは頭の「san: 」を付けない。
function fail(io: Io, json: boolean, code: string, message: string, prefix = true): void {
  io.err(json ? JSON.stringify({ error: { code, message } }) : prefix ? `san: ${message}` : message);
}

// 直に走らせた時（bin/san・node src/cli/san.ts）。SIGINT で待つ命令は静かに終わる。
export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  // 読み手が先に閉じた（| head・| true）: EPIPE を受けて静かに終わる
  for (const s of [process.stdout, process.stderr]) {
    s.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EPIPE") process.exit(EXIT.ok);
      throw e;
    });
  }
  const ac = new AbortController();
  process.on("SIGINT", () => {
    if (ac.signal.aborted) process.exit(130);   // 2 度目は待たずに終わる
    ac.abort();
  });
  try {
    const tty = process.stdout.isTTY === true;
    process.exitCode = await run(argv, {
      isTTY: tty, signal: ac.signal, ...(tty && process.stdout.columns ? { columns: process.stdout.columns } : {}),
      ...(process.stdin.isTTY ? { readSecret: (prompt: string) => readHidden(prompt, ac.signal) } : {}),
    });
  } catch (e) {
    process.stderr.write(`san: 内部の誤り: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = EXIT.fail;
  }
}

if (import.meta.main) await main();
