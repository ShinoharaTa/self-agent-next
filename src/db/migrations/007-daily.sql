-- 毎朝の記録と /san の直の道（docs/design/discord.md §6 の 1・§8 の D11）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

-- 毎朝の記録。1 日（設定の timezone の日付）に 1 行。Server が落ちていて時刻を過ぎた時も、上がった後に 1 回だけ作る（2 回作らない）。
-- body は数の JSON（src/core/daily.ts の DailyCounts）。posted_at は口が #右腕 に出した時刻（出したのは 1 回だけ）
CREATE TABLE daily_reports (
  server_id TEXT NOT NULL REFERENCES servers(id),
  date TEXT NOT NULL,                  -- YYYY-MM-DD（記録を出す日。窓はその日の 08:00 の前の 24 時間）
  from_at INTEGER NOT NULL,
  to_at INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  posted_at INTEGER,
  PRIMARY KEY (server_id, date)
) STRICT;

-- /san の直の道（A10・A13・A14 の via=discord）で使った interaction。1 つの interaction で 2 回動かさない（id は SHA-256 だけ）
CREATE TABLE discord_commands (
  interaction_sha256 TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  action TEXT NOT NULL,
  at INTEGER NOT NULL
) STRICT;
