-- M1 の台帳（docs/design/m1-core.md §1）。11 表をこの 1 本で作る。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT;

-- M1 は自分の 1 行。初回の起動で作る
CREATE TABLE servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- path は realpath 済みの絶対パス。policy は §5.4
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'claude',
  policy TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  UNIQUE (server_id, name),
  UNIQUE (server_id, path)
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  runtime TEXT NOT NULL,
  conversation_id TEXT,
  title TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  prompt_hash TEXT,
  status_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle', 'queued', 'running', 'waiting_approval', 'quota_wait', 'failed', 'interrupted'))
) STRICT;
CREATE UNIQUE INDEX sessions_conversation ON sessions (server_id, runtime, conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX sessions_status ON sessions (server_id, status);

-- via: 'web'|'cli'（M4 で 'discord'）
CREATE TABLE turns (
  id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  status TEXT NOT NULL
    CHECK (status IN ('queued', 'running', 'waiting_approval', 'quota_wait', 'done', 'failed', 'stopped', 'interrupted', 'retried')),
  origin TEXT NOT NULL CHECK (origin IN ('owner', 'retry')),
  via TEXT NOT NULL,
  prompt TEXT NOT NULL,
  retry_of TEXT REFERENCES turns(id),
  attempt INTEGER NOT NULL DEFAULT 0,
  retry_due_at INTEGER,
  owner_boot TEXT,
  unit TEXT,
  error_kind TEXT,
  error_raw TEXT,
  usage TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
) STRICT;
CREATE INDEX turns_session ON turns (session_id, created_at);
CREATE INDEX turns_status ON turns (status);
-- 1 セッションに生きたターンは 1 つだけ
CREATE UNIQUE INDEX turns_live ON turns (session_id) WHERE status IN ('queued', 'running', 'waiting_approval');

-- 追記だけ。body は {text}、tool だけ {call_id,name,summary,ok}
CREATE TABLE lines (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_id TEXT REFERENCES turns(id),
  kind TEXT NOT NULL CHECK (kind IN ('user', 'assistant', 'tool', 'system')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX lines_session ON lines (session_id, seq);

CREATE TABLE devices (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
) STRICT;

-- rule = 当たった型の名前（§5.3）。via（決めた入口）: 'web'|'cli'|'timer'|'system'
CREATE TABLE approvals (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  summary TEXT NOT NULL,
  rule TEXT NOT NULL,
  danger INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'allowed', 'denied', 'expired', 'cancelled')),
  answer TEXT,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  via TEXT,
  device_id TEXT REFERENCES devices(id),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX approvals_status ON approvals (status, expires_at);
CREATE INDEX approvals_session ON approvals (session_id);

-- account = 設定に書いた名前（メールは持たない）。window = 'five_hour' など（無い基盤は ''）
CREATE TABLE quotas (
  server_id TEXT NOT NULL REFERENCES servers(id),
  runtime TEXT NOT NULL,
  account TEXT NOT NULL,
  "window" TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('allowed', 'warning', 'rejected')),
  resets_at INTEGER,
  seen_at INTEGER NOT NULL,
  raw TEXT,
  PRIMARY KEY (server_id, runtime, account, "window")
) STRICT;

CREATE TABLE notices (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'question', 'failed', 'interrupted', 'done', 'signin_expiry')),
  session_id TEXT REFERENCES sessions(id),
  turn_id TEXT REFERENCES turns(id),
  approval_id TEXT REFERENCES approvals(id),
  dedupe_key TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL,
  due_at INTEGER,
  created_at INTEGER NOT NULL,
  handled_at INTEGER,
  sent_at INTEGER,
  send_error TEXT
) STRICT;
CREATE INDEX notices_open ON notices (handled_at, due_at, created_at);

-- 追記だけ
CREATE TABLE audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  via TEXT NOT NULL,
  device_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}'
) STRICT;
CREATE INDEX audit_target ON audit (target);
