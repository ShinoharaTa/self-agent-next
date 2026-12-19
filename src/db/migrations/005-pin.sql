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
