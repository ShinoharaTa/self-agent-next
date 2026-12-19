// pin set|clear|status|unlock（A31〜A34。docs/design/discord.md §6 の PIN・D8）。印の在る所から使えない（san.ts が先に断る）。
// Server は普通のシェルからだけ受ける（基盤の子・Discord の口・右腕・確かめられない要求元は 403。TCP には無い）。
// set は PIN を引数に取らない（シェルの履歴・ps に残さない）。端末から、打った字を出さずに 2 回読む。端末でなければ使い方の誤り。
import { Aborted } from "../client.ts";
import { emit, paint, parse, UsageError, type Cmd } from "./common.ts";

type Status = { state: "unset" | "set" | "locked"; fails: number; fails_max: number; card_fails_max: number; set_at: number | null; locked_at: number | null };

const USAGE = "使い方: san pin set|clear|status|unlock";

function lines(c: Cmd, s: Status): string[] {
  if (s.state === "unset") return ["PIN: 未設定（Discord から危険の印は許せない）"];
  if (s.state === "locked") return [paint(c, "red", `PIN: 閉じている（続けて ${s.fails_max} 回違えた）。san pin unlock で開ける`)];
  return [`PIN: 決めてある（続けて違えた数 ${s.fails}/${s.fails_max}）`];
}

export async function pin(c: Cmd, args: string[]): Promise<void> {
  const sub = args[0];
  if (sub !== "set" && sub !== "clear" && sub !== "status" && sub !== "unlock") throw new UsageError(USAGE);
  parse(args.slice(1), {}, { min: 0, max: 0, usage: `san pin ${sub}` });
  if (sub === "status") {
    const s = await c.client.call<Status>("GET", "/api/pin");
    return emit(c, s, () => lines(c, s));
  }
  if (sub === "clear") {
    const s = await c.client.call<Status>("DELETE", "/api/pin");
    return emit(c, s, () => ["PIN を消した（Discord から危険の印は許せない）"]);
  }
  if (sub === "unlock") {
    const s = await c.client.call<Status>("POST", "/api/pin/unlock", {});
    return emit(c, s, () => ["Discord からの危険の許しを開けた（違えた数を 0 に）"]);
  }
  if (!c.readSecret) throw new UsageError("san pin set は端末から打つ（引数・パイプでは受けない）");
  const first = await c.readSecret("PIN（6 桁以上の数字か 8 字以上）: ");
  const second = await c.readSecret("もう一度: ");
  if (first !== second) throw new UsageError("2 回の PIN が違う。決めていない");
  const s = await c.client.call<Status>("POST", "/api/pin", { pin: first });
  emit(c, s, () => ["PIN を決めた（違えた数を 0 に・閉じていれば開けた）"]);
}

// 端末から、打った字を出さずに 1 行読む（raw モード。Enter で終わり・Backspace で 1 字消す・Ctrl-C / Ctrl-D で止める）。
// 促しは stderr に。読んだ値はどこにも書かない
export function readHidden(prompt: string, signal?: AbortSignal): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY) return reject(new UsageError("san pin set は端末から打つ（引数・パイプでは受けない）"));
    process.stderr.write(prompt);
    let buf = "";
    const done = (e: Error | null): void => {
      stdin.off("data", onData);
      signal?.removeEventListener("abort", onAbort);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (e) reject(e);
      else resolve(buf);
    };
    const onAbort = (): void => done(new Aborted("止めた"));
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(null);
        if (ch === "\u0003" || ch === "\u0004") return done(new Aborted("止めた"));
        if (ch === "\u007f" || ch === "\b") buf = [...buf].slice(0, -1).join("");
        else buf += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    signal?.addEventListener("abort", onAbort, { once: true });
    stdin.resume();
  });
}
