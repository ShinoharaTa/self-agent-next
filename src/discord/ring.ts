// 口の投稿の鳴らし方（docs/design/discord.md §1.1・§4・§8 の D11）。決めは src/core/ring.ts の表。ここはその決めを投稿の形にするだけ。
// - mention: 頭に <@owner> を 1 回（1 投稿に 1 回。分けた投稿は最初の通だけ）。allowed_mentions は owner だけ。ほかの通は鳴らさない
// - quiet: mention 無し・allowed_mentions は空・SUPPRESS_NOTIFICATIONS
// - plain: mention 無し・allowed_mentions は空（通知の抑えは付けない。オーナーの発言への右腕の返事）
// どの形も URL の先読みをしない（SUPPRESS_EMBEDS）
import { ringOf, type Ring, type RingEvent } from "../core/ring.ts";
import { MessageFlag, type AllowedMentions, type Snowflake } from "./types.ts";

export type Ringed = { content: string; allowed_mentions: AllowedMentions; flags: number };

export const CONTENT_MAX = 2000;   // 1 通の上限（UTF-16 の単位）

// 鳴らす投稿の頭。2000 字で分ける物は、分ける前にこれを頭に入れる（分けた後に足すと 1 通目が上限を超えて 400 になる）
export const mentionHead = (ownerId: Snowflake): string => `<@${ownerId}> `;

// 1 通目（first）だけが鳴りうる。content は出口を通した後の本文（頭に mentionHead が在れば足さない）。
// 上限を超える物は最後の守りで切る（呼び手が頭を入れてから分けていれば、ここでは切れない）
export function ringed(ring: Ring, ownerId: Snowflake, content: string, first = true): Ringed {
  if (ring === "mention" && first) {
    const head = mentionHead(ownerId);
    return { content: clip(content.startsWith(head) ? content : head + content), allowed_mentions: { parse: [], users: [ownerId] }, flags: MessageFlag.SuppressEmbeds };
  }
  return {
    content: clip(content), allowed_mentions: { parse: [] },
    flags: MessageFlag.SuppressEmbeds | (ring === "plain" ? 0 : MessageFlag.SuppressNotifications),
  };
}

// 出来事から（表を引く）
export function ringedFor(e: RingEvent, ownerId: Snowflake, content: string, o: { first?: boolean; followed?: boolean } = {}): Ringed {
  return ringed(ringOf(e, o.followed === undefined ? {} : { followed: o.followed }), ownerId, content, o.first ?? true);
}

function clip(s: string): string {
  if (s.length <= CONTENT_MAX) return s;
  const cut = /[\uD800-\uDBFF]/.test(s[CONTENT_MAX - 3] ?? "") ? CONTENT_MAX - 3 : CONTENT_MAX - 2;   // サロゲートの対を割らない
  return s.slice(0, cut) + " …";
}
