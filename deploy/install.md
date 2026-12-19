# 入れ方・起こし方・止め方（Server の常駐・`san`・仮の Web）

正は `docs/design/m1-core.md` の §4.1（待ち受けと段）・§7（認証）・§8（置き場と unit）。ここは手で打つ手順だけを書く。
コマンドは全部オーナーが打つ。`sudo` が要る所は【sudo】と印を付けた。

> **issue #43 が閉じるまで常駐させない**（unit を入れて `enable` しない）。それまでは 8 の「常駐の前に確かめる事」を、手で起こした Server で確かめる段。

## 0. 前提

- Node は `~/.nvm` の v24（`source ~/.nvm/nvm.sh` の後に `node -v`）
- リポジトリの直下で `npm ci` が済んでいる
- 待ち受けは `127.0.0.1:8810` とソケット `$XDG_RUNTIME_DIR/self-agent-next/api.sock` だけ。`0.0.0.0` には出さない
- ログアウトしていても user unit が動く設定（linger）か確かめる: `loginctl show-user "$USER" -p Linger` が `Linger=yes`。`no` なら【sudo】`sudo loginctl enable-linger "$USER"`

### 今の self-agent と並べて動かす

> 今の self-agent は 2026-12-18 に止めた（フックを外し、unit を止めて自動起動を無効に）。下は並べて動かしていた時の決まり

今の self-agent は別の unit 名（`self-agent.service`）・別のポート・別のデータ置き場で動いている。こちらは unit 名 `self-agent-next.service`・ポート 8810・置き場 `~/.local/share/self-agent-next` と `~/.config/self-agent-next` で、名前もポートも重ならない。
起こす前に `ss -ltnp | grep 8810` が空である事を確かめる（塞がっていれば Server は終了コード 1 で上がらない）。今の self-agent の unit には触らない。

## 1. 設定ファイル

`~/.config/self-agent-next/config.json`（0600）。知らない鍵は起動のエラーになる。項目は §8 の表。

```sh
mkdir -p ~/.config/self-agent-next && chmod 700 ~/.config/self-agent-next
cat > ~/.config/self-agent-next/config.json <<'EOF'
{
  "server_name": "<この機械の呼び名>",
  "owner_login": "<Tailscale のログイン名>",
  "public_origin": "https://<機械の名前>.<tailnet の名前>.ts.net:9445",
  "timezone": "Asia/Tokyo"
}
EOF
chmod 600 ~/.config/self-agent-next/config.json
```

- `owner_login` が空だと、ブラウザからは全部 403（ソケットの CLI は通る）
- `public_origin` は 5 の `tailscale serve` の URL と同じにする（Host と Origin の検査に使う。違うと全部 403 `bad_host`）
- 承認の形は `claude.permission_mode`（既定 `"auto"`。`docs/design/discord.md` §3.5）。`"auto"` は Claude のオートモードで、カードになるのは危険の印・`self`・`remote_destroy`・`secret` と、分類器が止め続けた物・質問だけ。**退き方**（オートモードが使えない・ターンが「オートモードで起きなかった」で失敗する時）: 設定に `"claude": { "permission_mode": "cards" }` を足し（`claude` が在ればその中に足す）、`systemctl --user restart self-agent-next` で上げ直す。今の判定のまま全部カードに戻る。走っているターンには効かない
- **上げ直す前に確かめる**（`"auto"` の時。`docs/design/discord.md` §3.5）:
  - user（`~/.claude/settings.json`）・プロジェクトの `.claude/settings.json`・`settings.local.json` の `autoMode.allow` に規則が在ると、ターンが起きない（「autoMode.allow に規則が在る…子を起こさない」で失敗）。分類器を緩める規則なので外す（`"$defaults"` だけなら残してよい）。`autoMode.environment` はそのままでよい
  - `permissions.allow` のうち Bash・PowerShell の物は分類器に回る（san が `classifyAllShell` を渡す）。ほかの道具（Read・Write・Edit・WebFetch・MCP など）の物は分類器もカードも通らずに走りうるので、秘密の置き場・外への送り・書き込みの許しを外しておく。在ればターンの始めに会話へ「許可の一覧（permissions.allow）に Bash・PowerShell 以外が N 件在る（道具: …）」の行が出る。`permissions.additionalDirectories`・プロジェクト側の `autoMode.environment` も数の行が出る（断らない）
- 知らせを Discord に送るなら `"webhook_url": "<Discord の Webhook の URL>"` を足す（ログには出ない）。**Discord の口が有効な間（`san status --json` の `discord.enabled` が true）は送らない**（知らせは口が `#右腕` に出す。D11）。`san discord off` の間だけ送る。鍵は消さなくてよい

## 2. `san`（CLI）を入れる

Server と同じ機械で、Unix ソケット越しに API を使う。`bin/san` を `~/.local/bin/san` に symlink する。

```sh
cd <リポジトリ>
ln -s "$PWD/bin/san" ~/.local/bin/san
san --help
```

- `bin/san` は `#!/usr/bin/env node` で動く。**PATH に node（24 以上）が無いと、シェルは終了コード 127（`env: 'node': No such file or directory`）で止まる**。非対話のシェル（ssh の 1 行・cron）は nvm の PATH が無いので、`source ~/.nvm/nvm.sh` の後に呼ぶか、`~/.local/bin/node` に node の symlink を置く
- Node が 24 より古いと「Node 24 以上が要る」で終了コード 1

## 3. unit を書き出す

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

## 4. 起こす・止める・見る

```sh
systemctl --user enable --now self-agent-next   # 起こす（#43 が閉じるまでは打たない）
systemctl --user status self-agent-next          # 状態
journalctl --user -u self-agent-next -f          # ログ
systemctl --user restart self-agent-next         # 起こし直す（コードを更新した後）
systemctl --user stop self-agent-next            # 止める（Restart=always でも stop なら上がり直さない）
ss -ltnp | grep 8810                             # 127.0.0.1:8810 だけで、0.0.0.0 が無い事
```

- 止めても、実行中のターンの子（`san-<server_id>-<turn_id>.scope`）は止まらない。次の起動でそのターンは「中断」になり、scope は止められる。［続ける］で続きから頼める
- **要求元の見分けが壊れた時**（`san status` に「要求元の見分けが働いていない」）: Server はソケットの要求を health・status・`san discord off` のほかは断り、Discord の口と右腕も断る。CLI で直せない間の退き先は `systemctl --user stop self-agent-next-discord.service`（Discord の口を止める）か、上の `stop` で Server を止める（`docs/design/discord.md` §6）
- SIGTERM でも SIGKILL でも 5 秒後に上がり直す（`Restart=always`）。5 分に 5 回より多く起こし直すと `start-limit-hit` で上がらなくなる（落ちた回も、手で打った `restart` も数に入る）。そのときは `journalctl` を見て直し、`systemctl --user reset-failed self-agent-next` の後に `systemctl --user start self-agent-next`

## 5. 外から開く（tailscale serve）

> スマホには不要（仮の Web を開く時だけ）。D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10

端末の登録（6）より先に済ませる（登録の URL は `public_origin` で出る）。

```sh
tailscale serve --bg --https=9445 http://127.0.0.1:8810
tailscale serve status
```

- 9443・9444・8444 は使用中なので 9445 を使う（§8）
- operator の設定が無いと `sudo` が要る【sudo】: `sudo tailscale serve --bg --https=9445 http://127.0.0.1:8810`
- 確かめ: スマホ（tailnet の中）で `https://<機械の名前>.<tailnet の名前>.ts.net:9445/` を開き、上に「仮」と出て、右上が「接続」になる事。
  403 `bad_host` なら、`public_origin` が開いた URL の origin と違う（Host がそのまま渡っていない時も同じ。その時は `tailscale serve status` を貼って相談）
- やめる: `tailscale serve --https=9445 off`

## 6. 端末の登録（承認と設定の変更に要る）

> スマホには不要（仮の Web を開く時だけ）。D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10

ブラウザで承認・許可の組・端末の操作をするには、その端末を 1 回だけ登録する（§7）。

1. SSH 先で `san device pair`（出る URL は `<public_origin>/#pair=<合言葉>`。合言葉は 1 回きり・10 分）
2. その URL を、登録したい端末（スマホ）のブラウザで開き、名前を確かめて［この端末を登録］を押す
3. 設定の画面の「端末」に出る。失くした端末は同じ画面の［失効］か `san device revoke <id>` で外す

合言葉と URL はログ・チャットに貼らない（10 分の間は、それを開いた人が端末になれる）。

作業セッションでは、Claude の設定（`~/.claude/settings.json`・プロジェクトの `.claude/settings*.json`）の `permissions.allow` と skill の `allowed-tools` は効かない（san の判定だけで決まる。deny は効く）。
よく使う命令は、プロジェクトの許可の組（`bash_allow`・`tools_allow`）に入れる。
Skill と MCP の道具は、読むだけでも毎回カードになる（MCP は `tools_allow` に個別の道具名を入れれば外せる。Skill は外せない）。

## 7. 戻し方（常駐をやめて、跡を消す）

```sh
systemctl --user disable --now self-agent-next
rm ~/.config/systemd/user/self-agent-next.service
systemctl --user daemon-reload
systemctl --user reset-failed self-agent-next 2>/dev/null
systemctl --user list-units 'san-*.scope'          # 残ったターンの子。在れば 1 つずつ止める
systemctl --user stop <上で出た san-….scope>
tailscale serve --https=9445 off                   # 5 をした時だけ
rm ~/.local/bin/san                                # 2 をした時だけ
```

- データ（台帳・控え）は `~/.local/share/self-agent-next/`、設定は `~/.config/self-agent-next/`。消すと台帳と端末の登録が無くなる（戻せない）。残しておけば、もう一度入れた時にそのまま続きから使える

## 8. 常駐の前に確かめる事（#43 が閉じる前に、手で起こした Server で）

- [ ] SIGTERM と SIGKILL のどちらで止めても、30 秒以内に上がり直し、一覧が元のまま: `kill -TERM $(systemctl --user show -p MainPID --value self-agent-next)`（`-KILL` も）の後に `status`
- [ ] 実行中のターンが在る間に止めて上げ直すと、そのターンが「中断」になり、`systemctl --user list-units 'san-*.scope'` に何も残らない
- [ ] `tailscale serve` 越しで Host がそのまま渡る（`bad_host` にならない）
- [ ] iOS Safari で: `#pair=` の URL から登録できる（Cookie が残る）・画面を裏にして戻ると流れが続く（SSE の繋ぎ直し）・承認カードの［許す］が通る
- [ ] `ss -ltnp` に `0.0.0.0:8810` が無い

## 9. 仮の Web の画面

| 画面 | 何ができるか |
|---|---|
| あなたの番 | 承認待ち・質問・失敗・中断と、完了などの知らせ。上の 1 行に実行中・順番待ち・枠待ちの数 |
| セッション | 全部のセッション。あなたの番が先頭 |
| セッションの中 | 行の流れ（SSE）・発言・止める・続ける・やり直さない・片付ける・承認カード |
| 承認カード | セッションの題・命令の全文（見えない文字は ‹U+…› で出す）・型・危険の印・残り時間・許す / 断る。危険な物は 2 段目の確認がカードの上に出る。決まったカードはその場に結果を出して残る |
| 新しく | プロジェクトを選び、最初の発言で始める（モデルと考える深さは後から変えられない） |
| 設定 | この端末・端末の一覧と失効・プロジェクトの許可の組・プロジェクトの登録 |

本番の画面は #26。仮の画面は「仮」と出す。

## 10. Discord の口（まだ起こさない）

> **今は入れても起こさない**（`enable` も `start` もしない）。Server の側の有効・無効（`san status --json` の `discord.enabled`・`san discord on|off`）は D2a、進み具合は D6、カードは D7、PIN は D8。起こすのは試験 1（`docs/design/discord.md` §7・§8）

Server とは別の user unit `self-agent-next-discord.service`。Gateway は 1 本。**同じ Bot のトークンを 2 つのプロセスで繋がない。**

1. 口の設定（トークン）を置く。鍵は `token` だけ。オーナーとサーバーの id はここに置かない（Server の設定。§3.4）。口の intents は GUILDS・GUILD_MESSAGES・**MESSAGE CONTENT（特権）**（D9a。オーナーの発言を右腕に渡す）。**Developer Portal で MESSAGE CONTENT を点けてから口を上げる**（11 の 1。点けていないと close 4014 で終了コード 2）

```sh
cat > ~/.config/self-agent-next/discord.json <<'JSON'
{ "token": "<Bot のトークン>" }
JSON
chmod 600 ~/.config/self-agent-next/discord.json
```

2. unit を書き出す（埋め方は 3 と同じ）

```sh
cd <リポジトリ>
source ~/.nvm/nvm.sh
NODE="$(readlink -f "$(command -v node)")"
REPO="$(pwd)"
sed -e "s|@NODE_BIN@|$(dirname "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@NODE@|$(echo "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@REPO@|$(echo "$REPO" | sed "s|^$HOME|%h|")|g" \
    deploy/self-agent-next-discord.service > ~/.config/systemd/user/self-agent-next-discord.service
systemd-analyze --user verify ~/.config/systemd/user/self-agent-next-discord.service
systemctl --user daemon-reload
```

3. 見る・止める

```sh
journalctl --user -u self-agent-next-discord -f    # READY が出れば Gateway に繋がった（トークンは出ない）
systemctl --user stop self-agent-next-discord      # 止める（Gateway を閉じて静かに終わる）
```

- 口は Server が有効と言う時（`san status --json` の `discord.enabled` が true）だけ繋ぐ。無効なら繋がずに終わり、上げ直さない（終了コード 3）。動いている間に無効にされた時も、次に出す前に気付いて何も出さずに 3 で終わる
- 進み具合（D6）は Server の設定の `discord.guild_id` と `discord.owner_user_id` が両方在る時だけ出す。category `san`・`#右腕`・プロジェクトの channel・webhook・スレッドは口が作る（在れば使う）。対応表と webhook の token は口の DB `~/.local/share/self-agent-next/discord.sqlite`（0600。Server の置き場の下）に置き、ログに出さない。category・channel が @everyone に見える（VIEW_CHANNEL の deny が無い）と分かったら、進み具合を出さずに止まる（ログに 1 行。権限を直して口を上げ直す）
- カード（D7）は `#右腕` に Bot の投稿で出る。押せるのはオーナーだけ。見せた入力が元と違う物（伏せた・見えない字を除いた・` を替えた）・長すぎる物は［許す］が無く、`san approve <id> [--danger]` で答える。問いが 2 つ以上の質問は `san answer`
- `/san`（D11）: 口は起動の時に、設定の `discord.guild_id` の guild の command として `/san` を 1 つ登録する（global にはしない。同じなら送らない）。既定で管理者にだけ見える（`default_member_permissions: "0"`。オーナーが guild の持ち主でない時は、サーバー設定の「連携サービス」で自分に許す）。使えるのはオーナーだけ・`#右腕`・プロジェクトの channel・スレッドの中だけ。返事は押した本人にだけ見える。`new` `send` `stop` は右腕を通さず Server に直に頼む（右腕が落ちた・枠が無い時の道）。`full` は終わったターンの返事の全文（秘密を読んだかもしれないターンは出さない。CLI の `san read`）
- **`/san` が出ない時**: ログに「/san を登録できない（applications.commands の scope か権限が無い…）」が出ていれば、Bot を `applications.commands` の scope 付きで招き直す（Developer Portal の OAuth2 → URL Generator で scope に `bot` と `applications.commands` の両方を選び、出た URL で同じ guild に招く。Bot の役割と権限はそのまま）。口を上げ直すと登録する。登録できなくても口は `/san` なしで動く
- 毎朝の記録（D11）: Server が設定の `timezone` の 08:00 に前の 24 時間を数え、口が `#右腕` に 1 通出す（鳴らさない）。Server が落ちていて時刻を過ぎた時は上がった後に 1 回（抜けた日は遡らない）。同じ物は `san report`（日は `san report --date YYYY-MM-DD`）
- 危険の印（D8）は［許す…（PIN）］が出る（押すと PIN を打つ modal。PIN が未設定・閉じている時は Server が断る）。見えない所・見慣れない字・長い空白が在る時は［断る］だけで、許すのは `san approve <id> --danger`
4. PIN を決める（D8。オーナーの手作業。SSH の普通のシェルで。Discord・右腕・作業セッションの中からは断られる）

```sh
san pin set       # 端末から 2 回打つ（字は出ない。引数には取らない = シェルの履歴に残らない）。6 桁以上の数字か 8 字以上
san pin status    # 未設定 / 決めてある（続けて違えた数）/ 閉じている
san pin unlock    # 続けて 5 回違えて閉じた時に開ける（san pin set で決め直しても開く）
san pin clear     # 消す（Discord から危険の印は許せなくなる）
```

- Server は PIN を台帳（`~/.local/share/self-agent-next/ledger.sqlite`。0600）に scrypt の値だけで持つ。平文はどこにも残らない
- **PIN の限界**: PIN が守るのは「Discord のアカウントだけを取られた時」。(1) この機械の同じユーザーで口の unit に入れた者は、オーナーが 1 回打てば平文の PIN を見られる (2) 台帳を読めた者は、6 桁の数字なら手元で約 1 日で総当たりできる。**心配なら 8 字以上の英数字にする** (3) 下の modal の欄は伏せ字にならない
- **Discord の modal に伏せ字の欄は無い**: 打った PIN は画面に見える。人に画面を見られない所で打つ。画面の写し・録画に PIN が入らないようにする。漏れたと思ったら `san pin set` で決め直す
- 違えるたびに `#右腕` に 1 行（`san inbox` にも出る）。カード 1 枚で 3 回違えるとそのカードは Discord から許せない。続けて 5 回違えると Discord からの危険の許しが閉じ、`#右腕` に 1 行出る。CLI の `san pin unlock` で開ける

- トークン・intents の誤り（close 4004・4013・4014 など）と設定の誤りは終了コード 2 で、上げ直さない。`journalctl` を見て直し、`systemctl --user reset-failed self-agent-next-discord` の後に起こす
- 口を止めても殺しても Server は動いたまま
- 戻し方: `systemctl --user disable --now self-agent-next-discord` → `rm ~/.config/systemd/user/self-agent-next-discord.service` → `systemctl --user daemon-reload`

## 11. 右腕（まだ起こさない）

> **今は入れても起こさない**（`enable` も `start` もしない）。会話の続き（resume）・終わりの報告・続きの送りは D9b。起こすのは試験 2（`docs/design/discord.md` §7・§8）

Server・口とは別の user unit `self-agent-next-hand.service`。中で上げたままの Claude 1 つ（Agent SDK・サブスク）が動き、道具は san の 8 つだけ（`session_list` `session_read` `session_new` `session_send` `session_stop` `session_continue` `project_list` `inbox_list`）。Bot のトークンは持たない（Discord に出すのは口）。

1. **Developer Portal（オーナーの手作業）**: 今の Bot のアプリの「Bot」の頁で **Privileged Gateway Intents の MESSAGE CONTENT INTENT** を点けて保存する（ほかの特権の intent は点けない）。点けた後に口を上げ直す。Bot がサーバーに 100 を超えて入っていなければ審査は要らない
2. unit を書き出す（埋め方は 3 と同じ。名前は完全一致で。Server はこの名前・`Transient=no`・入れた unit ファイルで右腕と見分ける）。**drop-in（`self-agent-next-hand.service.d/`）を置かない・unit ファイルを symlink にしない**（環境・ExecStart を足すと右腕の決まりの外で動く）

```sh
cd <リポジトリ>
source ~/.nvm/nvm.sh
NODE="$(readlink -f "$(command -v node)")"
REPO="$(pwd)"
sed -e "s|@NODE_BIN@|$(dirname "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@NODE@|$(echo "$NODE" | sed "s|^$HOME|%h|")|g" \
    -e "s|@REPO@|$(echo "$REPO" | sed "s|^$HOME|%h|")|g" \
    deploy/self-agent-next-hand.service > ~/.config/systemd/user/self-agent-next-hand.service
systemd-analyze --user verify ~/.config/systemd/user/self-agent-next-hand.service
systemctl --user daemon-reload
```

3. 見る・止める

```sh
journalctl --user -u self-agent-next-hand -f    # 「受け取りを始めた」が出れば Server に繋がった
systemctl --user stop self-agent-next-hand      # 止める（Claude を閉じて終わる。残った発言には口が「右腕は今答えられない」を出す）
```

- 右腕の cwd は `~/.local/share/self-agent-next/hand`（空の専用フォルダ。右腕が作る）。中に何か在ると上がらない（終了コード 2）
- auto memory も止める（`autoMemoryEnabled:false`）。起きた Claude の道具の一覧（init の `tools`）が 8 つと 1 つでも違えば、右腕は起動をやめる（終了コード 2。上げ直さない）。組み込みの道具（Bash・Read・Edit など）・user と project の設定・CLAUDE.md・hooks・skill・plugin・ほかの MCP・claude.ai のコネクタは渡さない
- 右腕は承認・答え・PIN・設定を持たない（Server も `via=hand` に 403）。起こす・送る・続けるはオーナーの発言のターンだけ（札。Server がオーナーの原文を添える）
- 右腕が落ちている・枠が切れた・1 時間の上限（20 ターン）の時は、口が「右腕は今答えられない」を出す。カードと進み具合は右腕に頼らずに出る
- 報告（D9b）: 右腕が札で送ったターン（オーナーの札か続きの札）が終わる・誤りで止まると（カードの待ちは渡さない）、Server が右腕に報告を渡し、右腕の返事が `#右腕` に出る。右腕が落ちている間の報告は捨てる（数は `san status --json` の `hand.reports_dropped`）。右腕の起こす・送る・報告の回数は Server が数え、上限に当たると `#右腕` と `san inbox` に 1 行
- 会話は `~/.local/share/self-agent-next/hand-conversation.json` に持ち、上げ直しても同じ会話で続く。新しい会話から始めたい時は、右腕を止めてこのファイルを消してから上げる。同じ会話を続けて 2 回引き継げなかった時は、古い id が `previous` に残る（戻すなら右腕を止めて `conversation_id` に書き戻す）
- `san discord off` で口と一緒に止まる（Server が `via=hand` を全部 403 にし、unit を止める）。`san discord on` の後に上げる
- 戻し方: `systemctl --user disable --now self-agent-next-hand` → `rm ~/.config/systemd/user/self-agent-next-hand.service` → `systemctl --user daemon-reload` → `rm -r ~/.local/share/self-agent-next/hand ~/.local/share/self-agent-next/hand-conversation.json`
