// read <session> [--follow]（A12・A19）。--follow は SSE の line を出し続け、切れたら最後の seq の続きから繋ぎ直す。
// reset（出し直しが上限を超えた）が来たら A12 で続きを読み直す。SIGINT で静かに終わる。
// --json: --follow 無しは A12 の応答を 1 行、--follow は 1 行ごとに 1 つの JSON（NDJSON）。
import { setTimeout as sleep } from "node:timers/promises";
import { ApiError, Unreachable, type Frame } from "../client.ts";
import { enc, paint, parse, type Cmd } from "./common.ts";

type Line = { seq: number; turn_id: string | null; kind: string; body: Record<string, unknown> | null; created_at: number };

const PAGE = 500;

// 端末を書き換える制御文字を落とす（改行とタブは残す）。
function clean(s: unknown): string {
  return String(s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u009b]/g, "");
}

export function lineText(c: Cmd, l: Line): string {
  const b = l.body ?? {};
  if (l.kind === "user") return paint(c, "bold", `> ${clean(b.text)}`);
  if (l.kind === "assistant") return clean(b.text);
  if (l.kind === "tool") return paint(c, "dim", `$ ${clean(b.name)} ${clean(b.summary ?? "")}${b.ok === false ? " ✗" : ""}`.trimEnd());
  return paint(c, "dim", `· ${clean(b.text)}`);
}

export async function read(c: Cmd, args: string[]): Promise<void> {
  const { values, positionals } = parse(args, { follow: { type: "boolean", short: "f" } }, { min: 1, max: 1, usage: "san read <session> [--follow]" });
  const sid = positionals[0]!;
  const path = `/api/sessions/${enc(sid)}/lines`;
  const first = await c.client.call<{ lines: Line[]; more: boolean }>("GET", path);
  if (!values.follow) {
    if (c.json) c.io.out(JSON.stringify(first));
    else for (const l of first.lines) c.io.out(lineText(c, l));
    return;
  }

  let last = 0;
  const show = (l: Line): void => {
    if (l.seq <= last) return;
    last = l.seq;
    c.io.out(c.json ? JSON.stringify(l) : lineText(c, l));
  };
  for (const l of first.lines) show(l);

  // last より後を A12 で読み切る
  const catchUp = async (): Promise<void> => {
    for (;;) {
      const r = await c.client.call<{ lines: Line[]; more: boolean }>("GET", `${path}?after=${last}&limit=${PAGE}`);
      for (const l of r.lines) show(l);
      if (!r.more || r.lines.length === 0) return;
    }
  };

  let down = false;   // 切れている間（繋ぎ直しの知らせを 1 回だけ出す）
  while (!c.signal.aborted) {
    let chain = Promise.resolve();
    let failed: unknown = null;
    const onFrame = (f: Frame): void => {
      chain = chain.then(async () => {
        if (failed) return;
        if (f.event === "hello") {
          if (down) c.io.err("繋ぎ直した");
          down = false;
        } else if (f.event === "line") {
          const d = f.data as (Line & { session_id: string }) | undefined;
          if (d && d.session_id === sid) show(d);
        } else if (f.event === "reset") {
          await catchUp();
        }
      }).catch((e: unknown) => {
        failed ??= e;
      });
    };
    try {
      await c.client.events(String(last), onFrame, c.signal);
      await chain;
      if (failed) throw failed;
    } catch (e) {
      if (!(e instanceof Unreachable || e instanceof ApiError)) throw e;
      if (e instanceof ApiError && e.status !== 503 && e.status < 500) throw e;   // 断られた（繋ぎ直しても同じ）
    }
    if (c.signal.aborted) return;
    if (!down) c.io.err("切れた。繋ぎ直す…");
    down = true;
    try {
      await sleep(c.retryMs, undefined, { signal: c.signal });
    } catch {
      return;   // SIGINT
    }
  }
}
