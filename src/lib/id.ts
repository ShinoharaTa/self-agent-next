// 台帳の id（docs/design/m1-core.md §1）。`<接頭辞><ms の 36 進 9 桁><乱数 36 進 8 桁>`、[a-z0-9] だけ。
// 機械をまたいでも衝突しないよう、時刻に乱数を足す。
import { randomInt } from "node:crypto";

// 接頭辞: sv = Server・p = プロジェクト・s = セッション・t = ターン・a = 承認・n = 知らせ・d = 端末・b = 起動（boot_id）
export type IdPrefix = "sv" | "p" | "s" | "t" | "a" | "n" | "d" | "b";

const RANDOM_SPACE = 36 ** 8;

export function newId(prefix: IdPrefix, now: number = Date.now()): string {
  const time = Math.floor(now).toString(36).padStart(9, "0");
  const random = randomInt(RANDOM_SPACE).toString(36).padStart(8, "0");
  return prefix + time + random;
}
