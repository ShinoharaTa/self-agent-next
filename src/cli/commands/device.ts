// device pair（A24）・list（A22）・revoke（A23）。全部、印の在る所から使えない（san.ts が先に断る）。
// 合言葉は pair の URL の中でだけ出す（--json でも code を別に出さない）。
import { clip, emit, enc, hhmm, paint, parse, UsageError, type Cmd } from "./common.ts";

type Device = { id: string; label: string; created_at: number; last_seen_at: number | null; current: boolean };

export async function device(c: Cmd, args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === "pair") {
    parse(rest, {}, { min: 0, max: 0, usage: "san device pair" });
    const r = await c.client.call<{ code: string; url: string; expires_at: number }>("POST", "/api/devices/pair-code", {});
    emit(c, { url: r.url, expires_at: r.expires_at }, () => [
      "この URL を端末のブラウザで 1 回開く",
      r.url,
      paint(c, "dim", `${hhmm(r.expires_at)} まで・1 回きり`),
    ]);
  } else if (sub === "list") {
    parse(rest, {}, { min: 0, max: 0, usage: "san device list" });
    const list = await c.client.call<Device[]>("GET", "/api/devices");
    emit(c, list, () => (list.length === 0 ? ["組にした端末は無い"] : list.flatMap((d) => [
      `${clip(d.label, 24)} ${d.id}`,
      `  最後 ${d.last_seen_at ? new Date(d.last_seen_at).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" }) : "-"}`,
    ])));
  } else if (sub === "revoke") {
    const { positionals } = parse(rest, {}, { min: 1, max: 1, usage: "san device revoke <id>" });
    const id = positionals[0]!;
    await c.client.call("DELETE", `/api/devices/${enc(id)}`);
    emit(c, { id, revoked: true }, () => [`失効した ${id}`, paint(c, "dim", "開いている画面は再読み込みまで残る")]);
  } else {
    throw new UsageError("使い方: san device pair|list|revoke <id>");
  }
}
