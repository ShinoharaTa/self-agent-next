// サインインの見張り（docs/design/m1-core.md §1 notices・§4.2 A3・§10 #22。要求 R3）。
// 起動の 30 秒後に 1 回、以後 24 時間ごとに基盤の probe を呼び、最後の結果をメモリに持つ（A3 の signin）。
// 期限の 7 日前から（切れた後・サインインしていない時も）、Server の名前つきの signin_expiry を 1 日 1 回だけ作る。
// 1 日 1 回は dedupe_key `signin:<基盤>:<その日>`（日付は設定の時刻帯）で守る。
import type { Probe, Runtime, RuntimeId } from "../runtime/types.ts";
import type { Ctx } from "../core/store.ts";
import { createNotice } from "../core/notices.ts";

export const FIRST_CHECK_MS = 30_000;
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const WARN_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;

const NAME: Record<RuntimeId, string> = { claude: "Claude", codex: "Codex", agy: "agy", fake: "fake" };

export type SigninStatus = { runtime: RuntimeId; signed_in: boolean; expires_at: number | null; checked_at: number };

export type SigninDeps = {
  ctx: Ctx;
  runtimes: Pick<Runtime, "id" | "probe">[];   // Runtime の probe だけを使う
  serverName: string;                          // 設定の server_name
  timezone: string | null;                     // 設定の timezone（null = 機械の時刻帯）
};

export type SigninWatch = {
  status(): SigninStatus[];   // A3 の signin。まだ見ていなければ []
  check(): Promise<void>;     // 1 回見る（タイマーからも呼ぶ）
  stop(): void;
};

// その時刻の日付（YYYY-MM-DD。設定の時刻帯）。
export function localDate(at: number, timezone: string | null): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone ?? undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

// 知らせの本文。秘密・パスを含めない（Server の名前・基盤・期限の日付だけ）。
export function signinBody(serverName: string, runtime: RuntimeId, probe: Probe, now: number, timezone: string | null): string {
  const who = `${serverName} の ${NAME[runtime]}`;
  if (!probe.signedIn) return `${who} はサインインしていません`;
  if (probe.expiresAt === null || probe.expiresAt <= now) return `${who} のサインインが切れました`;
  const days = Math.ceil((probe.expiresAt - now) / (24 * 60 * 60 * 1000));
  return `${who} のサインインが ${localDate(probe.expiresAt, timezone)} に切れます（あと ${days} 日）`;
}

// 知らせが要るか。期限が無い（切れない）なら要らない。
function needsNotice(p: Probe, now: number): boolean {
  if (!p.signedIn) return true;
  return p.expiresAt !== null && p.expiresAt - now <= WARN_BEFORE_MS;
}

export function startSigninWatch(deps: SigninDeps): SigninWatch {
  const { ctx } = deps;
  const last = new Map<RuntimeId, SigninStatus>();
  let cancel: (() => void) | null = null;
  let stopped = false;

  async function check(): Promise<void> {
    for (const rt of deps.runtimes) {
      let p: Probe;
      try {
        p = await rt.probe();
      } catch (err) {
        // 見られなかった時は前の結果を残し、知らせも作らない。値は出さない
        console.error(`notify: ${rt.id} の probe に失敗した（${err instanceof Error ? err.name : "unknown"}）`);
        continue;
      }
      if (stopped) return;
      const now = ctx.clock.now();
      last.set(rt.id, { runtime: rt.id, signed_in: p.signedIn, expires_at: p.expiresAt, checked_at: now });
      if (!needsNotice(p, now)) continue;
      createNotice(ctx, {
        kind: "signin_expiry",
        dedupeKey: `signin:${rt.id}:${localDate(now, deps.timezone)}`,
        body: signinBody(deps.serverName, rt.id, p, now, deps.timezone),
      });
    }
  }

  function schedule(ms: number): void {
    cancel = ctx.clock.setTimeout(() => {
      if (stopped) return;
      schedule(CHECK_EVERY_MS);
      check().catch((err: unknown) => console.error(`notify: サインインの見張りに失敗した（${err instanceof Error ? err.name : "unknown"}）`));
    }, ms);
  }
  schedule(FIRST_CHECK_MS);

  return {
    status: () => [...last.values()],
    check,
    stop() {
      stopped = true;
      cancel?.();
    },
  };
}
