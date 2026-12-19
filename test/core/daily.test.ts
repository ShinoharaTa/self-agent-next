// 毎朝の記録の時刻と「1 日に 1 回」（src/core/daily.ts。docs/design/discord.md §8 の D11）。数え方は test/http/daily.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { DailyReports, dailyLines, dueDay, ensureReport, latestReport, localAt, windowOf, type DailyCounts } from "../../src/core/daily.ts";
import { createBus } from "../../src/core/bus.ts";
import { createCtx } from "../../src/core/store.ts";
import { createFakeClock } from "../helpers/fake-clock.ts";
import { openTmpDb } from "../helpers/tmp-db.ts";

const H = 60 * 60_000;

test("時刻: 設定の timezone の 08:00。過ぎていれば今日、まだなら昨日。窓はその前の 24 時間", () => {
  // 2026-12-19 07:59 JST（= 12-18 22:59Z）は昨日、08:00 JST からは今日
  assert.equal(dueDay(Date.UTC(2026, 11, 18, 22, 59), "Asia/Tokyo"), "2026-12-18");
  assert.equal(dueDay(Date.UTC(2026, 11, 18, 23, 0), "Asia/Tokyo"), "2026-12-19");
  assert.equal(localAt("2026-12-19", 8, "Asia/Tokyo"), Date.UTC(2026, 11, 18, 23, 0));
  assert.deepEqual(windowOf("2026-12-19", "Asia/Tokyo"), { from: Date.UTC(2026, 11, 17, 23, 0), to: Date.UTC(2026, 11, 18, 23, 0) });
  assert.equal(localAt("2026-12-19", 8, "UTC"), Date.UTC(2026, 11, 19, 8, 0));
  // 夏時間の境（ニューヨーク: 3 月 8 日に -05:00 → -04:00）
  assert.equal(localAt("2026-03-07", 8, "America/New_York"), Date.UTC(2026, 2, 7, 13, 0));
  assert.equal(localAt("2026-03-09", 8, "America/New_York"), Date.UTC(2026, 2, 9, 12, 0));
});

test("窓は暦で: 設定の timezone の 08:00 〜 翌 08:00。夏時間の境の日は 23・25 時間", () => {
  const H_ = 60 * 60_000;
  const len = (d: string, tz: string) => { const w = windowOf(d, tz); return (w.to - w.from) / H_; };
  assert.equal(len("2026-12-19", "Asia/Tokyo"), 24);
  assert.equal(len("2026-03-08", "America/New_York"), 23, "3 月 8 日の 2 時に 1 時間進む");
  assert.equal(len("2026-03-09", "America/New_York"), 24);
  assert.equal(len("2026-11-01", "America/New_York"), 25, "11 月 1 日の 2 時に 1 時間戻る");
  assert.deepEqual(windowOf("2026-03-08", "America/New_York"), { from: Date.UTC(2026, 2, 7, 13, 0), to: Date.UTC(2026, 2, 8, 12, 0) });
  assert.equal(windowOf("2026-03-09", "America/New_York").from, windowOf("2026-03-08", "America/New_York").to, "窓は隙間なく続く");
});

function setup(bornAt: number) {
  const t = openTmpDb();
  const clock = createFakeClock(bornAt);
  const ctx = createCtx(t.db, clock, createBus(), "v1");
  t.db.prepare("INSERT INTO servers (id, name, created_at) VALUES ('v1', 'N100', ?)").run(bornAt);
  const env = { home: "/nonexistent-home", dataDir: "/nonexistent-data", configDir: "/nonexistent-config", socketDir: "/nonexistent-run", port: 1 };
  return { t, clock, ctx, env };
}
const rows = (ctx: { db: { prepare(s: string): { all(): unknown[] } } }): string[] => (ctx.db.prepare("SELECT date FROM daily_reports ORDER BY date").all() as { date: string }[]).map((r) => r.date);

test("1 日に 1 回: 入れた時より前に終わる窓は作らない・時刻で作る・同じ日に 2 回作らない", () => {
  const born = Date.UTC(2026, 11, 15, 7, 40);   // 12-15 16:40 JST
  const { t, clock, ctx, env } = setup(born);
  try {
    assert.equal(ensureReport(ctx, env, "Asia/Tokyo"), false, "12-15 08:00 JST の窓は入れる前に終わった");
    const d = new DailyReports({ ctx, env, timezone: "Asia/Tokyo" });
    d.start();
    assert.deepEqual(rows(ctx), []);
    clock.advance(Date.UTC(2026, 11, 15, 23, 0) - born);   // 12-16 08:00 JST
    assert.deepEqual(rows(ctx), [], "時刻ちょうどは +1 秒後に作る");
    clock.advance(2_000);
    assert.deepEqual(rows(ctx), ["2026-12-16"]);
    assert.equal(ensureReport(ctx, env, "Asia/Tokyo"), false, "2 回作らない");
    clock.advance(24 * H);
    assert.deepEqual(rows(ctx), ["2026-12-16", "2026-12-17"]);
    // /san の interaction の表は、毎朝の記録の時に 7 日より古い行を消す
    ctx.db.prepare("INSERT INTO discord_commands (interaction_sha256, server_id, action, at) VALUES ('old', 'v1', 'send', ?), ('new', 'v1', 'send', ?)")
      .run(clock.now() - 7 * 24 * H - 1, clock.now() - 6 * 24 * H);
    clock.advance(24 * H);
    assert.deepEqual((ctx.db.prepare("SELECT interaction_sha256 AS h FROM discord_commands").all() as { h: string }[]).map((r) => r.h), ["new"]);
    d.close();
  } finally {
    t.close();
  }
});

test("Server が落ちていて時刻を過ぎた: 上がった後に最後の時刻の分を 1 回だけ（抜けた日は遡らない・上げ直しても 2 回作らない）。0 件は「動きなし」", () => {
  const born = Date.UTC(2026, 11, 15, 7, 40);
  const { t, clock, ctx, env } = setup(born);
  try {
    // 落ちている間（DailyReports が動いていない）に 3 日過ぎた
    clock.advance(3 * 24 * H);
    const up = new DailyReports({ ctx, env, timezone: "Asia/Tokyo" });
    up.start();
    assert.deepEqual(rows(ctx), ["2026-12-18"]);
    up.close();
    const again = new DailyReports({ ctx, env, timezone: "Asia/Tokyo" });
    again.start();
    assert.deepEqual(rows(ctx), ["2026-12-18"], "上げ直しても 2 回作らない");
    again.close();
    const r = latestReport(ctx)!;
    assert.equal(r.posted_at, null);
    const lines = dailyLines(r, "Asia/Tokyo");
    assert.deepEqual(lines, ["【毎朝の記録】12/17 08:00 〜 12/18 08:00（Asia/Tokyo）", "動きなし"]);
  } finally {
    t.close();
  }
});

test("記録の行: 分類器が通した push・マージ・外への書き込み・断った数・カードの答え（誰がどこから）が出る", () => {
  const c: DailyCounts = {
    sessions: 3, sessions_new: 1, turns: 7, ends: { done: 5, failed: 1, interrupted: 1, stopped: 0, quota_wait: 0 },
    classifier: { push: 2, merge: 1, outside: 4, denied: 3 },
    cards: { total: 5, questions: 1, allowed: 3, denied: 1, expired: 1, cancelled: 0, pending: 0, allowed_by: { discord: 2, cli: 1, other: 0 }, denied_by: { discord: 1, cli: 0, other: 0 } },
    pin: { wrong: 1, locked: 0 }, hand: { follow_sends: 2, limits: 0, reports_dropped: 1 },
  };
  const w = windowOf("2026-12-19", "Asia/Tokyo");
  const lines = dailyLines({ date: "2026-12-19", from_at: w.from, to_at: w.to, counts: c }, "Asia/Tokyo");
  assert.deepEqual(lines, [
    "【毎朝の記録】12/18 08:00 〜 12/19 08:00（Asia/Tokyo）",
    "セッション 3（新しく 1）· ターン 7（終わり 5・誤り 1・中断 1・止めた 0・枠待ち 0）",
    "分類器が通した: push 2 · マージ 1 · 作業フォルダの外への書き込み 4（概数。道具の行の要約に判定を掛け直した数。口が捨てた進み具合の投稿は含まない）",
    "分類器が断った: 3",
    "カード 5（質問 1）: 許した 3（Discord 2・CLI 1） · 断った 1（Discord 1） · 時間切れ 1 · 取り消し 0 · 待ち 0",
    "PIN の違い 1（閉じた 0）",
    "右腕: 続きの送り 2 · 上限に当たった 0 · 捨てた報告 1",
  ]);
});
