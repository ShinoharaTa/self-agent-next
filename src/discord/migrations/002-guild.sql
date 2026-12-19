-- 置き場の guild（PR #84 のレビュー）。設定の guild と違えば、置き場・webhook・スレッドの覚えを全部忘れて作り直す。
-- 置き場の行ごとにも guild を持ち、送る直前に設定の guild の物かを確かめる（001 の行は NULL = 使わずに作り直す）
CREATE TABLE meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;
ALTER TABLE places ADD COLUMN guild_id TEXT;
