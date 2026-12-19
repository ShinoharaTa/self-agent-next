// 口の投稿の鳴らし方（docs/design/discord.md §1.1・§4・§8 の D11）。決めは src/core/ring.ts の表。ここはその決めを投稿の形にするだけ。
// - mention: 頭に <@owner> を 1 回（1 投稿に 1 回。分けた投稿は最初の通だけ）。allowed_mentions は owner だけ。ほかの通は鳴らさない
// - quiet: mention 無し・allowed_mentions は空・SUPPRESS_NOTIFICATIONS
// - plain: mention 無し・allowed_mentions は空（通知の抑えは付けない。オーナーの発言への右腕の返事）
// どの形も URL の先読みをしない（SUPPRESS_EMBEDS）
import { ringOf, type Ring, type RingEvent } from "../core/ring.ts";
import { MessageFlag, type AllowedMentions, type Snowflake } from "./types.ts";

export type Ringed = { content: string; allowed_mentions: AllowedMentions; flags: number };

// 1 通目（first）だけが鳴りうる。content は出口を通した後の本文
export function ringed(ring: Ring, ownerId: Snowflake, content: string, first = true): Ringed {
  if (ring === "mention" && first) {
    return { content: `<@${ownerId}> ${content}`, allowed_mentions: { parse: [], users: [ownerId] }, flags: MessageFlag.SuppressEmbeds };
  }
  return {
    content, allowed_mentions: { parse: [] },
    flags: MessageFlag.SuppressEmbeds | (ring === "plain" ? 0 : MessageFlag.SuppressNotifications),
  };
}

// 出来事から（表を引く）
export function ringedFor(e: RingEvent, ownerId: Snowflake, content: string, o: { first?: boolean; followed?: boolean } = {}): Ringed {
  return ringed(ringOf(e, o.followed === undefined ? {} : { followed: o.followed }), ownerId, content, o.first ?? true);
}
