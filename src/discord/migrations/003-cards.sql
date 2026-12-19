-- カード（docs/design/discord.md §3.3・§3.4。D7）: 承認 1 つに 1 行。同じ承認に 2 枚目を出さない（口の上がり直しでも）。
-- parts は分けた通の全部（JSON の配列 [{text, nonce, id}]。nonce は送り直しで同じ投稿が返るように、送る前に決めて残す）。
-- message_id はボタンの付く通（分けた時は最後の通）で、A26 で Server に登録した物。content はその通の本文（書き換えの元）、
-- content_sha256 はその本文の SHA-256（押下の時に、押された投稿の本文と照らす）。input_sha256 は A17 の値を持ち回るだけ。
-- spec は押せる物（JSON: 許す・断る・質問の選択肢）。state: posting（出している）/ live（登録した・押せる）/ dead（登録できない・押せない）/ final（決まった）
CREATE TABLE cards (
  approval_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  parts TEXT NOT NULL,
  message_id TEXT,
  content TEXT NOT NULL DEFAULT '',
  content_sha256 TEXT,
  input_sha256 TEXT NOT NULL,
  spec TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('posting', 'live', 'dead', 'final')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX cards_message ON cards (message_id) WHERE message_id IS NOT NULL;
