-- 右腕の報告・続き・上限（docs/design/discord.md §2・§2.1・§8 の D9b）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。

-- 札の使用と、その送りで始まったターンを結ぶ（D2b のレビューの宿題）。続きの札は、報告したターンが札の送りで始まったターン
-- （か、そのやり直しのターン）の時だけ出す。起こすだけで本文の無い送り（A10 の text 無し）は NULL
ALTER TABLE grant_uses ADD COLUMN turn_id TEXT REFERENCES turns(id);
CREATE INDEX grant_uses_turn ON grant_uses (turn_id);

-- 右腕の回数の上限（Server の側で数える。右腕の上げ直しで戻らない）。new = 起こす（1 日）・send = 送る・続ける（1 時間）・
-- event = 出来事起点のターン（報告を配った数。1 時間）
CREATE TABLE hand_uses (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  server_id TEXT NOT NULL REFERENCES servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('new', 'send', 'event')),
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX hand_uses_at ON hand_uses (server_id, kind, at);

-- 上限の知らせ（kind 'hand'）を notices に作る。kind の CHECK は変えられないので作り直す（中身は写す。005-pin と同じ）
CREATE TABLE notices_new (
  id TEXT PRIMARY KEY NOT NULL,
  server_id TEXT NOT NULL REFERENCES servers(id),
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'question', 'failed', 'interrupted', 'done', 'signin_expiry', 'pin', 'hand')),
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
