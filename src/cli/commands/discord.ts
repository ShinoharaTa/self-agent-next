// discord off|on（A28。docs/design/discord.md §6 の止め手）。印の在る所から使えない（san.ts が先に断る）。
// Server は普通のシェルからだけ受ける（基盤の子・Discord の口・右腕・確かめられない要求元は 403）。旗は台帳に残り、再起動をまたぐ。
import { emit, paint, parse, UsageError, type Cmd } from "./common.ts";

export async function discord(c: Cmd, args: string[]): Promise<void> {
  const sub = args[0];
  if (sub !== "off" && sub !== "on") throw new UsageError("使い方: san discord off|on");
  parse(args.slice(1), {}, { min: 0, max: 0, usage: `san discord ${sub}` });
  const r = await c.client.call<{ enabled: boolean; stopped: string[]; failed: string[] }>("POST", "/api/discord", { enabled: sub === "on" });
  emit(c, r, () => [
    r.enabled ? "Discord と右腕を開けた" : "Discord と右腕を止めた（API は全部 403）",
    ...r.stopped.map((u) => `止めた ${u}`),
    ...r.failed.map((u) => paint(c, "red", `止められない ${u}`)),
  ]);
}
