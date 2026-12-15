// 本物の時計（ports.ts の Clock）。core・approvals・quota・notify は Date.now() と素の setTimeout を直に呼ばず、これを引数で受ける。
import type { Clock } from "../ports.ts";

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
};
