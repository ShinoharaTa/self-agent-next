-- 右腕の札（docs/design/discord.md §2.1。D2b）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

-- 札。id（乱数 128 bit）は持たず、SHA-256 だけを持つ。
-- owner = オーナーの発言 1 つに 1 枚（口が出す）。follow = 報告を起点にした続きの送りの札（parent の札の原文と残りの回数を使う。出すのは D9b）
CREATE TABLE grants (
  token_sha256 TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'follow')),
  parent TEXT REFERENCES grants(token_sha256),        -- follow: 起点のオーナーの札
  message_id TEXT,                                    -- owner: 結び付く発言（Discord の message id）
  text TEXT,                                          -- owner: オーナーの原文（送りに Server が添える）
  project_id TEXT REFERENCES projects(id),            -- owner: NULL = #右腕（登録済みの全部）／ follow: 報告したセッションのプロジェクト
  report_session_id TEXT REFERENCES sessions(id),     -- follow: どの報告から
  uses_left INTEGER CHECK (uses_left >= 0),           -- owner: 使える回数（5 から）
  follow_left INTEGER CHECK (follow_left >= 0),       -- owner: 続きの送りの残り（3 から。follow の札が減らす）
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER,                                   -- 右腕のターンの result・Server の起動で失効
  CHECK ((kind = 'owner' AND parent IS NULL AND message_id IS NOT NULL AND text IS NOT NULL AND uses_left IS NOT NULL AND follow_left IS NOT NULL)
      OR (kind = 'follow' AND parent IS NOT NULL AND project_id IS NOT NULL AND report_session_id IS NOT NULL))
) STRICT;

-- 1 つの発言に札は 1 枚
CREATE UNIQUE INDEX grants_message ON grants (server_id, message_id) WHERE kind = 'owner';

-- 札で送った先（続きの札は、その札で送ったセッションの報告からだけ出せる）
CREATE TABLE grant_uses (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  token_sha256 TEXT NOT NULL REFERENCES grants(token_sha256),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  action TEXT NOT NULL CHECK (action IN ('new', 'send', 'continue')),
  at INTEGER NOT NULL
) STRICT;

CREATE INDEX grant_uses_token ON grant_uses (token_sha256);
