// 知らせの出口（docs/design/m1-core.md §8 webhook_url・§10 #22）。Bus の notice.created を聞き、Webhook へ 1 回だけ送る。
// 形は Discord の Webhook の `{content}`（1 行・200 字まで。種類・Server の名前・セッションの題）。知らせの本文（返事の文・失敗の文）は載せない。
// メンションは鳴らさない（allowed_mentions を空に）。転送には付いて行かない。
// 送れなくても core は止めない。結果は notices の sent_at / send_error に残す。URL・本文・id はログにも例外の文にも出さない。
// D11（docs/design/discord.md §8「Webhook の知らせ（#22）を止める」）: Discord の口が有効な間（台帳の旗 discord_enabled = 1）は送らない
// （知らせは Discord の口が #右腕 に出す）。send_error に discord_on と残し、後で送り直さない。止め手（san discord off）の間だけ今までどおり送る。
// 設定の webhook_url は残してよい（消さなくても、Discord が有効な間は送らない）
import type { Bus } from "../ports.ts";
import type { Ctx } from "../core/store.ts";
import { discordEnabled } from "../core/discord-flag.ts";
import type { NoticeKind } from "../core/notices.ts";

export const CONTENT_MAX = 200;
export const SEND_TIMEOUT_MS = 5_000;   // 設計に再試行の定めが無いので、1 回だけ・5 秒で諦める

const LABEL: Record<NoticeKind, string> = {
  approval: "承認待ち", question: "質問", failed: "失敗", interrupted: "中断", done: "完了", signin_expiry: "サインインの期限", pin: "PIN", hand: "右腕の上限",
};

export type WebhookDeps = {
  ctx: Ctx;          // main.ts が core と同じ物を渡す
  bus: Bus;
  url: string;       // 設定の webhook_url。空なら何もしない
  fetch?: typeof fetch;   // テストで差し替える
};

export type Webhook = {
  stop(): void;            // 聞くのをやめ、送っている最中の物も止める（send_error=stopped）
  idle(): Promise<void>;   // 送っている最中の物が全部済むまで待つ（テストと終了の時）
};

type Row = { kind: NoticeKind; body: string; sent_at: number | null; title: string | null; server: string };

// 送る 1 行。改行は空白に畳み、200 字で切る。signin_expiry はセッションが無いので、Server が作った本文（期限の日付だけ）を使う。
export function formatContent(r: { kind: NoticeKind; server: string; title: string | null; body: string }): string {
  const subject = r.kind === "signin_expiry" ? r.body : (r.title ?? "");
  const line = `[${r.server}] ${LABEL[r.kind]}${subject ? `: ${subject}` : ""}`.replace(/\s+/g, " ").trim();
  return line.length > CONTENT_MAX ? line.slice(0, CONTENT_MAX - 1) + "…" : line;
}

export function startWebhook(deps: WebhookDeps): Webhook {
  const { ctx, bus, url } = deps;
  const send = deps.fetch ?? fetch;
  const inflight = new Set<Promise<void>>();
  const seen = new Set<string>();   // 送っている最中の id（sent_at を書く前の 2 度目を防ぐ）。済んだら消す
  const aborts = new Set<AbortController>();
  let stopped = false;
  if (url === "") return { stop() {}, idle: async () => {} };

  async function deliver(noticeId: string): Promise<void> {
    // 聞き手の中では読み書きしない（PR #36 の申し送り）。確定した後の次の番で読む
    await Promise.resolve();
    const row = ctx.db.prepare(
      `SELECT n.kind, n.body, n.sent_at, s.title, v.name AS server FROM notices n
       JOIN servers v ON v.id = n.server_id LEFT JOIN sessions s ON s.id = n.session_id WHERE n.id = ?`,
    ).get(noticeId) as Row | undefined;
    if (!row || row.sent_at !== null || stopped) return;
    if (discordEnabled(ctx)) {
      ctx.db.prepare("UPDATE notices SET send_error = ? WHERE id = ?").run("discord_on", noticeId);
      return;
    }
    const ac = new AbortController();
    aborts.add(ac);
    const cancel = ctx.clock.setTimeout(() => ac.abort(), SEND_TIMEOUT_MS);
    let error: string | null = null;
    try {
      const res = await send(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: formatContent(row), allowed_mentions: { parse: [] } }),
        redirect: "error",
        signal: ac.signal,
      });
      if (!res.ok) error = `http ${res.status}`;
      await res.body?.cancel().catch(() => {});
    } catch {
      // 例外の文は URL や宛先の名前を含みうるので使わない
      error = stopped ? "stopped" : ac.signal.aborted ? "timeout" : "network";
    } finally {
      cancel();
      aborts.delete(ac);
    }
    if (error === null) ctx.db.prepare("UPDATE notices SET sent_at = ?, send_error = NULL WHERE id = ?").run(ctx.clock.now(), noticeId);
    else {
      ctx.db.prepare("UPDATE notices SET send_error = ? WHERE id = ?").run(error, noticeId);
      console.error(`notify: Webhook に送れなかった（${error}）`);
    }
  }

  const off = bus.on((e) => {
    if (e.type !== "notice.created" || seen.has(e.noticeId)) return;
    seen.add(e.noticeId);
    const id = e.noticeId;
    const p = deliver(id).catch((err: unknown) => {
      // 台帳が閉じた後など。値は出さず種類だけ
      console.error(`notify: 送りの後始末に失敗した（${err instanceof Error ? err.name : "unknown"}）`);
    }).finally(() => seen.delete(id));
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  });

  return {
    stop() {
      stopped = true;
      off();
      for (const ac of aborts) ac.abort();
    },
    async idle() {
      while (inflight.size > 0) await Promise.all([...inflight]);
    },
  };
}
