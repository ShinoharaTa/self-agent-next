// Discord の止め手の旗（docs/design/discord.md §6 の止め手。D2a）。台帳の servers.discord_enabled に持ち、再起動をまたぐ。
// 0 の間、Server は via=discord・via=hand の全部の API を 403 discord_off にする（src/http/server.ts）。
// 書くのは CLI の `san discord off|on`（ソケットの普通のシェルからだけ）。
import { audit, type Actor } from "./audit.ts";
import type { Ctx } from "./store.ts";

export function discordEnabled(ctx: Ctx): boolean {
  const row = ctx.db.prepare("SELECT discord_enabled AS v FROM servers WHERE id = ?").get(ctx.serverId) as { v: number } | undefined;
  return row?.v === 1;
}

// detail は audit に足す物（要求元が分からない時の origin など）。
export function setDiscordEnabled(ctx: Ctx, enabled: boolean, actor: Actor, detail: Record<string, unknown> = {}): void {
  ctx.tx(() => {
    ctx.db.prepare("UPDATE servers SET discord_enabled = ? WHERE id = ?").run(enabled ? 1 : 0, ctx.serverId);
    audit(ctx, actor, enabled ? "discord.on" : "discord.off", ctx.serverId, detail);
  });
}
