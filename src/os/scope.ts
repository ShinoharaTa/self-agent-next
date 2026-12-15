// 一時 unit（systemd の scope）の扱い（docs/design/m1-core.md §8・§9）。OS に依る所はこのファイルだけ。
// 基盤の子は `systemd-run --user --scope` の中で起こし、止める時は scope ごと止める（子孫も残らない。m0 #11 の 2）。
import { execFile } from "node:child_process";
import type { Scopes } from "../ports.ts";

export type ScopeLimits = { memoryMax: string; tasksMax: number };   // 設定の scope.memory_max・scope.tasks_max
export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (command: string, args: string[]) => Promise<ExecResult>;

// 終了コードが 0 でなくても投げずに返す（呼び手が見る）。
export const execCommand: Exec = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { encoding: "utf8", timeout: 30_000 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== "number") return reject(err);   // 起こせなかった・時間切れ
      resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
    });
  });

// 名前の形。systemctl は glob を受けるので、`*` や空で他の unit を止め得ないよう、形の外は投げる。
const UNIT = /^san-[a-z0-9-]+\.scope$/;
const PREFIX = /^san-[a-z0-9-]+-$/;
function checkUnit(unit: string): void {
  if (!UNIT.test(unit)) throw new Error(`scope の名前が san-….scope の形でない: ${JSON.stringify(unit)}`);
}

// 命令を scope の中で起こす argv。systemd-run は scope を作って自分をそこへ移し、命令を exec する（stdin / stdout はそのまま繋がる）。
export function scopeCommand(unit: string, limits: ScopeLimits, command: string, args: readonly string[]): { command: string; args: string[] } {
  checkUnit(unit);
  return {
    command: "systemd-run",
    args: [
      "--user", "--scope", `--unit=${unit}`, "--quiet", "--collect",
      "-p", `MemoryMax=${limits.memoryMax}`, "-p", `TasksMax=${limits.tasksMax}`,
      "--", command, ...args,
    ],
  };
}

const LIVE = new Set(["active", "activating", "deactivating", "reloading"]);

export class SystemdScopes implements Scopes {
  readonly #exec: Exec;

  constructor(exec: Exec = execCommand) {
    this.#exec = exec;
  }

  async list(prefix: string): Promise<string[]> {
    if (!PREFIX.test(prefix)) throw new Error(`接頭辞が san-…- の形でない: ${JSON.stringify(prefix)}`);
    const r = await this.#exec("systemctl", ["--user", "list-units", "--type=scope", "--plain", "--no-legend", "--no-pager", "--", `${prefix}*`]);
    if (r.code !== 0) throw new Error(`systemctl list-units が終了コード ${r.code} で終わった: ${r.stderr.trim().split("\n")[0] ?? ""}`);
    const out: string[] = [];
    for (const line of r.stdout.split("\n")) {
      const [unit, , active] = line.trim().split(/\s+/);
      if (unit && unit.startsWith(prefix) && active && LIVE.has(active)) out.push(unit);
    }
    return out;
  }

  async stop(unit: string): Promise<void> {
    checkUnit(unit);
    const r = await this.#exec("systemctl", ["--user", "stop", "--", unit]);
    if (r.code === 0 || r.code === 5) return;   // 5 = 読み込まれていない（無い）。無ければ何もしない
    throw new Error(`systemctl stop が終了コード ${r.code} で終わった: ${r.stderr.trim().split("\n")[0] ?? ""}`);
  }
}
