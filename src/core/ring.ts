// 鳴らす（オーナーへの mention）の決め（docs/design/discord.md §1.1・§2・§4・§8 の D11）。口（src/discord）と Server（右腕の報告の配り）は
// どちらもこの表を引く。決めを 1 か所に置き、表をテスト（test/core/ring.test.ts）で固める。
// - mention = オーナーを鳴らす（投稿の頭に <@owner> を 1 回だけ。allowed_mentions は owner だけ。2 通目以降には付けない）
// - quiet = 鳴らさない（mention 無し・SUPPRESS_NOTIFICATIONS）
// - plain = mention 無し・通知の抑えも無し（オーナーの発言への右腕の返事。今までの形のまま）
// 同じ出来事で 2 か所を鳴らさない: 誤り・中断は口が `#右腕` に出す 1 行（turn_failed・turn_interrupted）だけが鳴り、右腕の報告（report_failed・
// report_interrupted）は鳴らさない。終わりは、札の送りで始まったターンなら右腕の報告（report_done）、ほかは口の 1 行（turn_done）の片方だけ。プロジェクトのスレッドの進み具合は全部 quiet（§4）。枠待ちは `#右腕` に出さず、スレッドでも鳴らさない（T2）
export type Ring = "mention" | "quiet" | "plain";

export type RingEvent =
  | "card"                 // 承認・質問のカードの頭
  | "card_failed"          // カードを出せなかった（承認待ちが CLI だけになる。カードの代わり）
  | "turn_failed"          // ターンが誤りで止まった（#右腕 に 1 行）
  | "turn_interrupted"     // ターンが中断した（Server の上げ直しなど。#右腕 に 1 行）
  | "turn_done"            // 札の送りで始まっていないターン（CLI・/san new・/san send）の終わり（#右腕 に 1 行。札の送りのターンは右腕の報告だけ）
  | "signin"               // サインインの期限（#22 の Webhook の代わり）
  | "report_done"          // 右腕の終わりの報告（続きを送らなかった時だけ鳴らす）
  | "report_failed"        // 右腕の誤りの報告（鳴らすのは turn_failed の 1 行）
  | "report_interrupted"   // 右腕の中断の報告（同じく turn_interrupted）
  | "hand_limit"           // 右腕の上限に当たった知らせ
  | "pin"                  // PIN の違い・閉じた・違いの後に許した
  | "unsafe"               // 置き場が公開になっていて止まった
  | "category_full"        // category の中の channel が上限
  | "hand_note"            // 右腕の 1 行の知らせ（会話を引き継げなかった）
  | "old_messages"         // 古い発言を受けなかった
  | "hand_reply"           // オーナーの発言への右腕の返事・「今答えられない」
  | "progress"             // スレッドの進み具合（開始・道具・承認待ち・終わり・誤り・中断・枠待ち）
  | "quota_wait"           // 枠待ち（T2。どこでも鳴らさない）
  | "daily"                // 毎朝の記録
  | "command";             // /san の返事（押した本人にだけ見える）

type Rule = Ring | "unless_follow";

export const RING_TABLE: Record<RingEvent, Rule> = {
  card: "mention",
  card_failed: "mention",
  turn_failed: "mention",
  turn_interrupted: "mention",
  turn_done: "mention",
  signin: "mention",
  report_done: "unless_follow",
  report_failed: "quiet",
  report_interrupted: "quiet",
  hand_limit: "mention",
  pin: "mention",
  unsafe: "mention",
  category_full: "quiet",
  hand_note: "quiet",
  old_messages: "quiet",
  hand_reply: "plain",
  progress: "quiet",
  quota_wait: "quiet",
  daily: "quiet",
  command: "quiet",
};

// その出来事の鳴らし方。followed = 右腕がその報告のターンで続きを送った（report_done だけが見る）
export function ringOf(e: RingEvent, o: { followed?: boolean } = {}): Ring {
  const r = RING_TABLE[e];
  if (r === "unless_follow") return o.followed === true ? "quiet" : "mention";
  return r;
}
