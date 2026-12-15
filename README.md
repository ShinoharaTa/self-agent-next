# self-agent-next

個人用の「作業セッションの司令塔」。複数の機械・複数の実行基盤（Claude Code / Codex / agy）の作業セッションを 1 か所で見て、頼み、承認する。self-agent の作り直し。

いまは方針を固める段で、実装はまだ無い。

- 要求と決定: `docs/REQUIREMENTS.md`
- 全体構成: `docs/design/architecture.md`
- 下調べ: `docs/research/`

## CLI（`san`）

Server と同じ機械で、Unix ソケット越しに API を使う。入れるときは `bin/san` を symlink する（node 24 が PATH に在ること）。

```sh
ln -s "$PWD/bin/san" ~/.local/bin/san
san --help
```
