# 入れ方・起こし方・止め方（Server の常駐と、仮の Web）

正は `docs/design/m1-core.md` の §4.1（待ち受けと段）・§7（認証）・§8（置き場と unit）。ここは手で打つ手順だけを書く。
コマンドは全部オーナーが打つ。`sudo` が要る所は印を付けた。

## 0. 前提

- Node は `~/.nvm` の v24（`source ~/.nvm/nvm.sh` の後に `node -v`）
- リポジトリの直下で `npm ci` が済んでいる
- 待ち受けは `127.0.0.1:8810` とソケット `$XDG_RUNTIME_DIR/self-agent-next/api.sock` だけ。`0.0.0.0` には出さない

## 1. 設定ファイル

`~/.config/self-agent-next/config.json`（0600）。知らない鍵は起動のエラーになる。項目は §8 の表。

```sh
mkdir -p ~/.config/self-agent-next && chmod 700 ~/.config/self-agent-next
cat > ~/.config/self-agent-next/config.json <<'EOF'
{
  "server_name": "<この機械の呼び名>",
  "owner_login": "<Tailscale のログイン名（tailscale status で見える物）>",
  "public_origin": "https://<機械の名前>.<tailnet の名前>.ts.net:9445",
  "timezone": "Asia/Tokyo"
}
EOF
chmod 600 ~/.config/self-agent-next/config.json
```

- `owner_login` が空だと、ブラウザからは全部 403（ソケットの CLI は通る）
- `public_origin` は 5 の `tailscale serve` の URL と同じにする（Host と Origin の検査に使う。違うと全部 403 `bad_host`）
- 知らせを Discord に送るなら `"webhook_url": "<Discord の Webhook の URL>"` を足す（ログには出ない）

## 2. unit を書き出す

`deploy/self-agent-next.service` はひな形。node とリポジトリの場所を埋めて、`~/.config/systemd/user/` に書く。
unit の中で nvm.sh を読まないので、node の絶対パスを埋める（`~/.local/bin/node` のような symlink は `readlink -f` で実体にする）。
ホームの下のパスは `%h` に置き換える。

```sh
cd <リポジトリ>
source ~/.nvm/nvm.sh
NODE="$(readlink -f "$(command -v node)")"
REPO="$(pwd)"
mkdir -p ~/.config/systemd/user
sed -e "s|@NODE_BIN@|$(dirname "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@NODE@|$(echo "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@REPO@|$(echo "$REPO" | sed "s|^$HOME|%h|")|g" \
    deploy/self-agent-next.service > ~/.config/systemd/user/self-agent-next.service
systemd-analyze --user verify ~/.config/systemd/user/self-agent-next.service   # 何も出なければよい
systemctl --user daemon-reload
```

Node を上げたら（nvm の版が変わったら）、もう一度書き出して `daemon-reload` と `restart` をする。

## 3. 起こす・止める・見る

```sh
systemctl --user enable --now self-agent-next   # 起こす（ログインしていなくても上がる。linger は有効済み）
systemctl --user status self-agent-next          # 状態
journalctl --user -u self-agent-next -f          # ログ
systemctl --user restart self-agent-next         # 起こし直す（コードを更新した後）
systemctl --user stop self-agent-next            # 止める（Restart=always でも stop なら上がり直さない）
systemctl --user disable --now self-agent-next   # 常駐をやめる
ss -ltnp | grep 8810                             # 127.0.0.1:8810 だけで、0.0.0.0 が無い事
```

- 止めても、実行中のターンの子（`san-<server_id>-<turn_id>.scope`）は止まらない。次の起動でそのターンは「中断」になり、scope は止められる。［続ける］で続きから頼める
- SIGTERM でも SIGKILL でも 5 秒後に上がり直す（`Restart=always`）。5 分に 5 回より多く落ちると止まる（移行の失敗など）。そのときは `journalctl` を見て直し、`systemctl --user reset-failed self-agent-next` の後に起こす
- 上がり直しの確かめ（V1）: `kill -TERM $(systemctl --user show -p MainPID --value self-agent-next)`（と `-KILL`）の後、30 秒以内に `status` が active で、一覧が元のまま

## 4. 端末の登録（承認と設定の変更に要る）

ブラウザで承認・許可の組・端末の操作をするには、その端末を 1 回だけ登録する（§7）。

1. SSH 先で `san device pair`（CLI。出る URL は `<public_origin>/#pair=<合言葉>`。合言葉は 1 回きり・10 分）
   - CLI がまだ無い間は、ソケットに直に頼む:
     `curl -s --unix-socket "$XDG_RUNTIME_DIR/self-agent-next/api.sock" -X POST http://localhost/api/devices/pair-code`
2. その URL を、登録したい端末（スマホ）のブラウザで開き、名前を確かめて［この端末を登録］を押す
3. 設定の画面の「端末」に出る。失くした端末は同じ画面の［失効］で外す

合言葉と URL はログ・チャットに貼らない（10 分の間は、それを開いた人が端末になれる）。

## 5. 外から開く（tailscale serve）

```sh
tailscale serve --bg --https=9445 http://127.0.0.1:8810
tailscale serve status
```

- 9443・9444・8444 は使用中なので 9445 を使う（§8）
- operator の設定が無いと `sudo` が要る【sudo】: `sudo tailscale serve --bg --https=9445 http://127.0.0.1:8810`
- 確かめ: スマホ（tailnet の中）で `https://<機械の名前>.<tailnet の名前>.ts.net:9445/` を開き、上に「仮」と出て、接続が「接続」になる事。
  403 `bad_host` なら、`public_origin` が開いた URL の origin と違う（Host がそのまま渡っていない時も同じ。その時は `tailscale serve status` を貼って相談）
- やめる: `tailscale serve --https=9445 off`

## 6. 仮の Web の画面

| 画面 | 何ができるか |
|---|---|
| あなたの番 | 承認待ち・質問・失敗・中断と、完了などの知らせ。上の 1 行に実行中・順番待ち・枠待ちの数 |
| セッション | 全部のセッション。あなたの番が先頭 |
| セッションの中 | 行の流れ（SSE）・発言・止める・続ける・やり直さない・片付ける・承認カード |
| 承認カード | 命令の全文・型・危険の印・残り時間・許す / 断る。危険な物は 2 段目の確認がカードの上に出る |
| 新しく | プロジェクトを選び、最初の発言で始める（モデルと effort は後から変えられない） |
| 設定 | この端末・端末の一覧と失効・プロジェクトの許可の組・プロジェクトの登録 |

本番の画面は #26。仮の画面は「仮」と出す。
