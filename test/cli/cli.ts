// CLI のテストの台: test/http/app.ts の Server（一時の置き場・一時のソケット・偽の基盤）に、CLI の run を同じプロセスで呼ぶ。
import { run, type RunOptions } from "../../src/cli/san.ts";
import type { App } from "../http/app.ts";

export type Out = { code: number; out: string[]; err: string[]; text: string; json: any };

// san を 1 回走らせ、stdout・stderr の行と終了コードを返す。json は stdout の全体を JSON として読んだ物（読めなければ undefined）。
export async function san(app: App | null, argv: string[], o: RunOptions & { extraEnv?: Record<string, string> } = {}): Promise<Out> {
  const out: string[] = [];
  const err: string[] = [];
  const env = { ...(app?.env ?? {}), ...(o.extraEnv ?? {}), ...(o.env ?? {}) };
  const code = await run(argv, { retryMs: 50, ...o, env, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
  const text = out.join("\n");
  let json: any = undefined;
  try { json = JSON.parse(text); } catch { /* JSON でない */ }
  return { code, out, err, text, json };
}
