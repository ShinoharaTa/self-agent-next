-- Discord の口（docs/design/discord.md §3.4・§6 の止め手。D2a）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

-- 止め手の旗。0 の間は via=discord・via=hand の全部の API を 403 discord_off。入れた時は 0（san discord on で開ける）
ALTER TABLE servers ADD COLUMN discord_enabled INTEGER NOT NULL DEFAULT 0 CHECK (discord_enabled IN (0, 1));

-- カードの登録（POST /api/approvals/:id/card）。口が出した投稿の id と本文の SHA-256。先勝ち・1 承認に 1 つ
ALTER TABLE approvals ADD COLUMN card_message_id TEXT;
ALTER TABLE approvals ADD COLUMN card_content_sha256 TEXT;
