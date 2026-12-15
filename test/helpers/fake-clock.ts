// 偽の時計（ports.ts の Clock）。advance で進めた時だけ時刻が動き、期限の来た setTimeout を時刻順に呼ぶ。
import type { Clock } from "../../src/ports.ts";

type Timer = { id: number; at: number; fn: () => void };

export type FakeClock = Clock & {
  advance(ms: number): void;   // ms だけ進め、その間に期限の来た物を呼ぶ（呼ばれた中で足された物も、期限内なら呼ぶ）
  pending(): number;           // 待っている setTimeout の数
};

export function createFakeClock(start = 0): FakeClock {
  let now = start;
  let nextId = 0;
  let timers: Timer[] = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const timer = { id: nextId++, at: now + Math.max(0, ms), fn };
      timers.push(timer);
      return () => { timers = timers.filter((t) => t !== timer); };
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
      }
      now = end;
    },
    pending: () => timers.length,
  };
}
