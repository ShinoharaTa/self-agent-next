// 鳴らすかの表（src/core/ring.ts。docs/design/discord.md §1.1・§2・§4・§8 の D11）を固める。表を変える時はこのテストも変える
import assert from "node:assert/strict";
import { test } from "node:test";
import { RING_TABLE, ringOf } from "../../src/core/ring.ts";
import { ringed, ringedFor } from "../../src/discord/ring.ts";
import { MessageFlag } from "../../src/discord/types.ts";

const OWNER = "90001";

test("鳴らす表: カード・誤り・中断・続きを送らなかった終わり・札の送りでないターンの終わり・サインインの期限・上限・PIN・公開の置き場で止まった、だけが鳴る", () => {
  const rings = Object.keys(RING_TABLE).filter((e) => ringOf(e as keyof typeof RING_TABLE) === "mention").sort();
  assert.deepEqual(rings, ["card", "card_failed", "hand_limit", "pin", "report_done", "signin", "turn_done", "turn_failed", "turn_interrupted", "unsafe"].sort());
  // 枠待ち・進み具合・毎朝の記録・/san の返事・右腕の 1 行の知らせ・古い発言・category の上限は鳴らさない（T2）
  for (const e of ["quota_wait", "progress", "daily", "command", "hand_note", "old_messages", "category_full"] as const) assert.equal(ringOf(e), "quiet", e);
  // オーナーの発言への右腕の返事は mention 無し（通知の抑えも無し）
  assert.equal(ringOf("hand_reply"), "plain");
});

test("同じ出来事で 2 か所が鳴らない: 誤り・中断は口の 1 行だけが鳴り、右腕の報告は鳴らさない。終わりの報告は続きを送ったら鳴らさない", () => {
  assert.equal(ringOf("turn_failed"), "mention");
  assert.equal(ringOf("report_failed"), "quiet");
  assert.equal(ringOf("turn_interrupted"), "mention");
  assert.equal(ringOf("report_interrupted"), "quiet");
  assert.equal(ringOf("report_done"), "mention");
  assert.equal(ringOf("report_done", { followed: false }), "mention");
  assert.equal(ringOf("report_done", { followed: true }), "quiet", "自動で続いている間は鳴らさない");
  // 終わりは、札の送りのターンなら右腕の報告（report_done）、ほかは口の 1 行（turn_done）の片方だけ（Server の A4 の hand_report で分ける）
  assert.equal(ringOf("turn_done"), "mention");
});

test("投稿の形: mention は 1 通目の頭に 1 回だけ（allowed_mentions は owner だけ）。2 通目からと quiet は鳴らさない", () => {
  const m = ringed("mention", OWNER, "誤りで止まった");
  assert.equal(m.content, `<@${OWNER}> 誤りで止まった`);
  assert.deepEqual(m.allowed_mentions, { parse: [], users: [OWNER] });
  assert.equal(m.flags & MessageFlag.SuppressNotifications, 0);
  assert.equal(m.content.split(`<@${OWNER}>`).length - 1, 1, "1 投稿に 1 回");
  const second = ringed("mention", OWNER, "続き", false);
  assert.equal(second.content, "続き");
  assert.deepEqual(second.allowed_mentions, { parse: [] });
  assert.notEqual(second.flags & MessageFlag.SuppressNotifications, 0);
  const q = ringedFor("quota_wait", OWNER, "利用枠の上限");
  assert.deepEqual(q.allowed_mentions, { parse: [] });
  assert.ok(!q.content.includes("<@"));
  assert.notEqual(q.flags & MessageFlag.SuppressNotifications, 0, "枠待ちは鳴らさない（T2）");
  const p = ringedFor("hand_reply", OWNER, "はい");
  assert.equal(p.flags & MessageFlag.SuppressNotifications, 0);
  assert.deepEqual(p.allowed_mentions, { parse: [] });
  for (const r of [m, second, q, p]) assert.notEqual(r.flags & MessageFlag.SuppressEmbeds, 0, "URL の先読みをしない");
});
