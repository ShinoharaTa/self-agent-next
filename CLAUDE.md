# self-agent-next

個人用の「作業セッションの司令塔」。複数の機械の Server で動く作業セッション（Claude・Codex・agy）を、Discord から一か所で見て、承認し、頼む。
タスク・リマインド・予定を扱う常駐の相棒（右腕）はその後に足す。
Node 24 の TypeScript をビルドせずに直接動かす。公開リポジトリ。

## 文書の場所

- 要求・決定・制約: `docs/REQUIREMENTS.md`
- 全体構成・段（M0〜M7）: `docs/design/architecture.md`
- Discord と右腕のハブ（決定・形・承認・段取り D0〜D12）: `docs/design/discord.md`
- 進み具合（1 か所）: `docs/status.md`
- 決定の記録: `docs/decisions.md`

## コマンド

非対話シェルには Node の PATH が無い。毎回 `source ~/.nvm/nvm.sh` してから使う（v24.20.0）。

```sh
source ~/.nvm/nvm.sh
npm ci                  # 依存を入れる（package-lock.json のとおり）
npm run check           # 型検査（tsc --noEmit。出力はしない）
npm test                # test/**/*.test.ts を node:test で全件
npm run check:secrets   # git 管理下のファイルからトークン・ID・個人情報らしい物を探す
node --test test/check-secrets.test.ts   # 1 ファイルだけ回す
node src/cli/san.ts status   # CLI（動いている Server にソケットで繋ぐ）。テストは test/cli/ が一時の Server を起こす
```

秘密の検査は git の管理下のファイルだけを見るので、`git add` の後に流す。

## 最小テストの決め方

- 実装中は、変えたファイルに対応する test だけを回す（`scripts/foo.ts` → `test/foo.test.ts`）。
- 全件（`npm run check` / `npm test` / `npm run check:secrets`）は PR の前に 1 回だけ。

## コーディング規約

- erasable な TypeScript だけ（enum・namespace・引数プロパティを使わない）。型は剥がして実行される。
- ビルドしない。相対 import は `.ts` 拡張子を付ける（`import { x } from "./x.ts"`）。
- 依存は最小にし、入れるときは `npm install --save-exact` で exact 固定。package-lock.json も commit する。
- 公開リポジトリ。トークン・ID・メールアドレス・ホスト名などの個人情報を、コードにもログにも書かない。
  当たってよい値は `scripts/check-secrets.ts` の `ALLOW` に理由付きで足す。

## 進め方

- issue → ブランチ（`feature/*` `fix/*`）→ PR。main に直接 commit しない。1 PR = 1 論点。
- commit・push・マージはオーナーの明示の指示があったときだけ。
- 進み具合は `docs/status.md` に 1 行だけ足す・直す。決定は `docs/decisions.md` に 1 行足す。
- CLAUDE.md には進捗・PR 番号・経緯を書かない。決まり・コマンド・構成・罠が変わったときだけ直す。

## 罠

- 非対話シェルは nvm の PATH が無い。`source ~/.nvm/nvm.sh` を忘れると `node` / `npm` が見つからない。
- `pgrep -f` / `pkill -f` を待ちや停止に使わない。自分のシェルに一致して、待ちが終わらない・自分を殺す。
  待つなら PID（`kill -0 <pid>`）か出力ファイルで判定し、上限時間を付ける。止めるなら `ss -ltnp` で PID を確かめて `kill <pid>`。
- 要求元の見分け（`src/os/peer.ts`）は Node の内部の口 `_handle.fd` に頼る。Node を上げたら `san status --json` の `peer_check` が `ok` かを見る（`broken` だとソケット経由の承認が全部断られる）。
- dev サーバは `127.0.0.1` にバインドし、常駐させない。起動前に `ss -ltnp` で衝突を確かめ、確認が済んだら止める。
