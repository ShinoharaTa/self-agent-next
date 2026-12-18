-- 要約（docs/design/discord.md §5。D4）。ターンが result で終わった時に、最後の返事の <san-summary> の囲いの中（無ければ機械的に切った頭）と
-- 機械の控え（道具の回数・変えたファイルの数・掛かった時間・全文の字数）を JSON で持つ。誤り・中断で終わったターンは NULL（要約しない）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。
ALTER TABLE turns ADD COLUMN digest TEXT;

-- 承認の時に当たった型の全部（Verdict.kinds の JSON の配列）。代表の型（rule）が self・remote_destroy でも、secret の読み出しを見分ける。
-- 質問・この版より前の行は NULL（digest は rule で見る）
ALTER TABLE approvals ADD COLUMN kinds TEXT;
