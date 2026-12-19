// status（A3）と cache-check（A20）。
import { clip, emit, hhmm, paint, parse, type Cmd } from "./common.ts";

type Status = {
  server: { id: string; name: string; version: string; boot_at: number };
  quotas: { runtime: string; account: string; window: string; status: string; resets_at: number | null }[];
  signin: { runtime: string; signed_in: boolean; expires_at: number | null }[];
  counts: { inbox: number; running: number; queued: number; quota_wait: number };
  peer_check?: "ok" | "broken" | "skipped";
  discord?: { enabled: boolean; owner_set: boolean };
  permission_mode?: "auto" | "cards";
};

export async function status(c: Cmd, args: string[]): Promise<void> {
  parse(args, {}, { min: 0, max: 0, usage: "san status" });
  const s = await c.client.call<Status>("GET", "/api/status");
  emit(c, s, () => {
    const n = s.counts;
    const out = [
      `${paint(c, "bold", clip(s.server.name, 24))} v${clip(s.server.version, 10)}`,
      `番 ${n.inbox > 0 ? paint(c, "yellow", String(n.inbox)) : 0} 実行 ${n.running} 順番 ${n.queued} 枠待ち ${n.quota_wait}`,
    ];
    for (const q of s.quotas) {
      const mark = q.status === "allowed" ? "ok" : paint(c, q.status === "rejected" ? "red" : "yellow", clip(q.status, 10));
      out.push(`枠 ${clip(q.runtime, 8)} ${clip(q.window, 10)} ${mark}${q.resets_at ? ` ${hhmm(q.resets_at)}まで` : ""}`);
    }
    for (const g of s.signin) {
      out.push(`サインイン ${clip(g.runtime, 8)} ${g.signed_in ? "ok" : paint(c, "red", "切れ")}${g.expires_at ? ` ${new Date(g.expires_at).toLocaleDateString("ja-JP")}まで` : ""}`);
    }
    if (s.permission_mode) out.push(`承認 ${s.permission_mode === "auto" ? "オートモード（auto）" : paint(c, "yellow", "全部カード（cards）")}`);
    if (s.discord) out.push(`Discord ${s.discord.enabled ? "on" : "off"} · オーナーの id ${s.discord.owner_set ? "設定済み" : paint(c, "yellow", "未設定")}`);
    if (s.peer_check === "broken") out.push(paint(c, "red", "要求元の見分けが働いていない（health・status・discord off のほかと、Discord・右腕を断る）"));
    return out;
  });
}

export async function cacheCheck(c: Cmd, args: string[]): Promise<void> {
  parse(args, {}, { min: 0, max: 0, usage: "san cache-check" });
  const r = await c.client.call<{ total: number; changed: number; sessions: { id: string; title: string }[] }>("GET", "/api/cache-check");
  emit(c, r, () => [
    `変わる ${r.changed} / ${r.total}`,
    ...r.sessions.map((x) => `${x.id} ${clip(x.title, 12)}`),
  ]);
}
