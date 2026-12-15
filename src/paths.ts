// 置き場と名前（docs/design/m1-core.md §8）。データ・設定の先が ~/.claude の下なら断る（A7）。
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const APP = "self-agent-next";

export type Paths = {
  dataDir: string; // 台帳と控えの置き場
  ledger: string; // 台帳の SQLite
  config: string; // 設定の JSON
  socketDir: string; // ソケットのフォルダ（0700）
  socket: string; // API のソケット（0600）
};

type Env = Record<string, string | undefined>;

function homeOf(env: Env): string {
  return env.HOME || homedir();
}

// 在る所までを realpath で解き、無い残りをそのまま付ける（まだ作っていない置き場も symlink の先で比べる）。
function realpathLoose(p: string): string {
  const rest: string[] = [];
  let cur = resolve(p);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync(cur), ...rest);
}

export function isUnderClaudeDir(p: string, home: string = homedir()): boolean {
  const claude = realpathLoose(join(home, ".claude"));
  const rel = relative(claude, realpathLoose(p));
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

export function refuseUnderClaudeDir(what: string, p: string, home: string = homedir()): void {
  if (isUnderClaudeDir(p, home)) throw new Error(`${what} を ~/.claude の下に置けません`);
}

export function resolvePaths(env: Env = process.env): Paths {
  const home = homeOf(env);
  const dataDir = resolve(env.SAN_DATA_DIR || join(env.XDG_DATA_HOME || join(home, ".local", "share"), APP));
  const config = resolve(env.SAN_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), APP, "config.json"));
  refuseUnderClaudeDir("データの置き場", dataDir, home);
  refuseUnderClaudeDir("設定", config, home);
  if (!env.XDG_RUNTIME_DIR) throw new Error("XDG_RUNTIME_DIR が無いので、ソケットの置き場が決まりません");
  const socketDir = join(resolve(env.XDG_RUNTIME_DIR), APP);
  return { dataDir, ledger: join(dataDir, "ledger.sqlite"), config, socketDir, socket: join(socketDir, "api.sock") };
}
