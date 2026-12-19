// report [--date YYYY-MM-DD]（A41。docs/design/discord.md §8 の D11 の毎朝の記録）。口が #右腕 に出す物と同じ行。
// 日を省くと最後に作った記録。作っていない過去の日は Server がその場で数える（台帳には書かない）。
import { enc, parse, visible, type Cmd } from "./common.ts";

export async function report(c: Cmd, args: string[]): Promise<void> {
  const { values } = parse(args, { date: { type: "string" } }, { min: 0, max: 0, usage: "san report [--date YYYY-MM-DD]" });
  const date = typeof values.date === "string" ? values.date : undefined;
  const r = await c.client.call<{ report: { lines: string[] } | null }>("GET", `/api/reports/daily${date ? `?date=${enc(date)}` : ""}`);
  if (c.json) return c.io.out(JSON.stringify(r.report));
  if (!r.report) return c.io.out("記録が無い");
  for (const l of r.report.lines) c.io.out(visible(l));
}
