-- 要約（docs/design/discord.md §5。D4）。ターンが result で終わった時に、最後の返事の <san-summary> の囲いの中（無ければ機械的に切った頭）と
-- 機械の控え（道具の回数・変えたファイルの数・掛かった時間・全文の字数）を JSON で持つ。誤り・中断で終わったターンは NULL（要約しない）。
-- トランザクションと schema_migrations の行は db/migrate.ts が書く。ここに BEGIN / COMMIT を書かない。
ALTER TABLE turns ADD COLUMN digest TEXT;
