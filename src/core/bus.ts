// プロセス内の出来事（ports.ts の Bus）。SSE（#23）と知らせ（#22）が聞く。中身は id だけで、受けた側が台帳から読む。
import type { Bus, BusEvent } from "../ports.ts";

export function createBus(): Bus {
  const listeners = new Set<(e: BusEvent) => void>();
  return {
    emit(e) {
      for (const fn of [...listeners]) {
        try {
          fn(e);
        } catch (err) {
          // 聞き手の失敗で core を止めない（知らせの出口が落ちても動く。V5）。値は出さず、種類と文だけ
          console.error(`bus: 聞き手が ${e.type} で失敗した: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    on(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}
