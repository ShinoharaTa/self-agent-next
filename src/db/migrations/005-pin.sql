-- PIN（docs/design/discord.md §6 の PIN・§8 の D8）。Discord から危険の印の付いた承認を許す時の 2 段目。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

-- PIN は scrypt（塩付き）の値だけを持つ。平文は持たない。hash が NULL = 未設定（Discord から危険の印は許せない）
ALTER TABLE servers ADD COLUMN pin_hash TEXT;
ALTER TABLE servers ADD COLUMN pin_salt TEXT;
ALTER TABLE servers ADD COLUMN pin_params TEXT;          -- scrypt の値の作り方（{"N","r","p","len"} の JSON）
ALTER TABLE servers ADD COLUMN pin_set_at INTEGER;
-- 続けて違えた数（成功・san pin set・san pin unlock で 0）と、閉じた時刻（NULL = 開いている）。再起動で戻らない
ALTER TABLE servers ADD COLUMN pin_fails INTEGER NOT NULL DEFAULT 0 CHECK (pin_fails >= 0);
ALTER TABLE servers ADD COLUMN pin_locked_at INTEGER;

-- カード 1 枚（承認 1 つ）で違えた数。3 回でその承認は Discord から許せない
ALTER TABLE approvals ADD COLUMN pin_fails INTEGER NOT NULL DEFAULT 0 CHECK (pin_fails >= 0);

-- PIN の知らせ（違えた・閉じた・違いの後に許した）を notices に作る（D8 のレビュー）。kind の CHECK は変えられないので作り直す（中身は写す）
CREATE TABLE notices_new (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'question', 'failed', 'interrupted', 'done', 'signin_expiry', 'pin')),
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
INSERT INTO notices_new (id, server_id, kind, session_id, turn_id, approval_id, dedupe_key, body, due_at, created_at, handled_at, sent_at, send_error)
  SELECT id, server_id, kind, session_id, turn_id, approval_id, dedupe_key, body, due_at, created_at, handled_at, sent_at, send_error FROM notices;
DROP TABLE notices;
ALTER TABLE notices_new RENAME TO notices;
CREATE INDEX notices_open ON notices (handled_at, due_at, created_at);
