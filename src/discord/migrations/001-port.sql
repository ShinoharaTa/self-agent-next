-- 口の DB（docs/design/discord.md §4 の「数と置き場」・§6 の「ID を書かない」。D6）。Server の台帳とは別のファイル（Server の置き場の下の discord.sqlite）。
-- 番号は口の DB だけの並び（Server の台帳の src/db/migrations とは別）。トランザクションと schema_migrations の行は db/migrate.ts が書く。

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;

-- 置き場: category san・#右腕・プロジェクトの channel の id。key は 'category' / 'hand' / 'project:<プロジェクトの id>'
CREATE TABLE places (
  key TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL
) STRICT;

-- channel ごとの webhook。token は秘密（ログ・audit に出さない。口の redact に通す）
CREATE TABLE webhooks (
  channel_id TEXT PRIMARY KEY NOT NULL,
  webhook_id TEXT NOT NULL,
  token TEXT NOT NULL
) STRICT;

-- セッション = スレッド。turn_id は今のターン（開始の行で替える）、strict は秘密の置き場を読んだかもしれないターン（厳しい設定）
CREATE TABLE threads (
  session_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT,
  strict INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
) STRICT;

-- どこまで出したか（Server ごとに、出し終えた lines の seq）
CREATE TABLE cursor (
  server_id TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL
) STRICT;

-- 行に結び付かない投稿（終わり・承認待ち）を出した印。重ねて出さない
CREATE TABLE posted (
  key TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL
) STRICT;
