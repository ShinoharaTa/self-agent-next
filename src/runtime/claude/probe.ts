// サインインの見張り（Runtime.probe。docs/design/architecture.md §2・R3）。モデルを呼ばない。
// サインイン済みかは `claude auth status --json` の `loggedIn` で決める（無い・読めなければ未サインイン）。
// 期限は `claude auth status --text` の `Sign-in ends: between A and B (…)` を読み、早い方（A）にする。
import { execFile } from "node:child_process";
import type { Probe } from "../types.ts";

export type ProbeExec = (command: string, args: string[], env: Record<string, string>) => Promise<{ code: number; stdout: string }>;

// 終了コードが 0 でなくても投げずに返す。起こせない・30 秒を超えた時は投げる。
export const execProbe: ProbeExec = (command, args, env) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { env, encoding: "utf8", timeout: 30_000 }, (err, stdout) => {
      if (err && typeof err.code !== "number") return reject(err);
      resolve({ code: err ? (err.code as number) : 0, stdout });
    });
  });

const DAY = /(\d{4}-\d{2}-\d{2})(T[0-9:.]+Z)?/;

// 期限（ms）。読めなければ null。日付だけの値は UTC の 0 時として読む。
export function parseSignInEnds(text: string): number | null {
  const line = text.split("\n").find((l) => l.startsWith("Sign-in ends:"));
  if (!line) return null;
  const between = /between (\d{4}-\d{2}-\d{2}) and (\d{4}-\d{2}-\d{2})/.exec(line);
  const values = between ? [between[1]!, between[2]!] : [DAY.exec(line)?.[0]].filter((v): v is string => v !== undefined);
  const ms = values.map((v) => Date.parse(v.includes("T") ? v : `${v}T00:00:00Z`)).filter((n) => Number.isFinite(n));
  return ms.length ? Math.min(...ms) : null;
}

export async function probeClaude(exec: ProbeExec, claudePath: string, env: Record<string, string>): Promise<Probe> {
  const OUT = { signedIn: false, expiresAt: null };
  let loggedIn: unknown;
  try {
    loggedIn = (JSON.parse((await exec(claudePath, ["auth", "status", "--json"], env)).stdout) as { loggedIn?: unknown }).loggedIn;
  } catch {
    return OUT;
  }
  if (loggedIn !== true) return OUT;
  try {
    return { signedIn: true, expiresAt: parseSignInEnds((await exec(claudePath, ["auth", "status", "--text"], env)).stdout) };
  } catch {
    return { signedIn: true, expiresAt: null };
  }
}
