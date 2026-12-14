# M0 実測の結果: 常駐から Claude を起こす・再開する・許可を受ける（issue #11）

- 測った日: 2026-12-14。機械: N100（Ubuntu 24.04）
- 版: `@anthropic-ai/claude-agent-sdk` 0.3.346（同梱の `claude` 2.1.346。`~/.local/bin/claude` も 2.1.346）、Node 24.20.0
- 試しのスクリプト: `scripts/probe/claude-runtime.ts`（捨て。本体からは使わない）
- 認証: `~/.claude` の今の `/login` のまま。子の環境から `ANTHROPIC_*`・`CLAUDE_CODE_OAUTH_TOKEN`・親の Claude Code のセッションの印（`CLAUDECODE`・`CLAUDE_CODE_*` など）を落とした。一時 unit は user manager の環境から始まるので、もともと `ANTHROPIC_*` は無い
- モデルは既定のまま（init の `model` は既定値）。発言は「1 行で返事して」程度
- 作業フォルダ: `$CLAUDE_JOB_DIR` の下に `mktemp -d` で作った空のフォルダ（以下 `<probe-dir>`）。`~/.claude.json` の `projects` に、このフォルダも先祖（`/home/<user>`・`~/.claude`・`~/.claude/jobs`）も信頼済みとしては載っていない
- 記録の場所: `~/.claude/projects/<probe-dir を - に置き換えた名前>/`（試しの記録 4 つを残した）
- session id は頭の 8 文字だけ書く

## 使ったターン

| 試し | 項目 | 結果のターン（`num_turns`） |
|---|---|---|
| t1 | 1・4 | 1 |
| t2 | 5（t1 の再開） | 1 |
| s1 | 2（scope の中で 1 ターン通す） | 1 |
| s2 | 2（init を受けた所で scope を止める） | 0（返事の前に止めた。リクエストが出たかは分からないので 1 と数える） |
| p1 | 3 | 3（発言は 1 つ。道具の呼び出しを挟んでモデルを 3 回呼んだ） |
| 計 | | **発言 5 つ・`num_turns` の和 6（s2 を 1 と数えて 7）**（上限 10） |

## 1. user unit の中から `/login` のまま Agent SDK で 1 ターン — **通った**

- 手順: `systemd-run --user --unit=san-probe-turn1 --wait --pipe --collect -p RuntimeMaxSec=240 -- node scripts/probe/claude-runtime.ts --label t1 --cwd <probe-dir> --prompt "1 行で返事して: こんにちは"`
- 出力の要点:
  - 自分の cgroup: `san-probe-turn1.service`。落とした後に残る `ANTHROPIC_/CLAUDE` 系の変数: なし
  - init: `apiKeySource=none`・`claude=2.1.346`・`permissionMode=default`（設定に `defaultMode` が無いとき、SDK でも `default`）
  - `result: subtype=success is_error=false num_turns=1 duration_ms=779`
  - `rate_limit_event: status=allowed type=seven_day resetsAt=1797508800`（= 2026-12-17 12:00 UTC。**`resetsAt` は秒**。M0 の表 #4 の半分の答え）
- 別に見えた事: `~/.claude/settings.json` の hooks が SDK のセッションでも走った（`system/hook_started`・`hook_response`、記録に `SessionStart:startup` / `SessionStart:resume`）。今の self-agent の受け口を呼ぶフックが、新しい側のセッションにも反応する
- 設計への意味: §2.4 の「`~/.claude` をそのまま使い、API キーの変数を落とす」で、一時 unit の中からサブスクで動く【確】。切り替え（§9）までは、今の self-agent のフックが新しい側のセッションも拾う事を前提にする

## 2. `spawnClaudeCodeProcess` で子の `claude` を別の一時 unit に起こし、unit ごと止める — **通った**

- 手順: 試しのスクリプトを一時 service（`san-probe-spawn1` / `san-probe-spawn2`）で動かし、`spawnClaudeCodeProcess` で `systemd-run --user --scope --quiet --unit=san-probe-childN -p MemoryMax=2G -p TasksMax=256 -- <claude と引数>` を `child_process.spawn` する。`systemd-run --scope` は scope を作って自分を移し、コマンドを exec するので、SDK が受け取る `ChildProcess` の stdin / stdout はそのまま `claude` に繋がる。
  子孫が残らないかを見るため、scope の中で `sh -c '(setsid sleep 900 &); exec "$@"'` を挟み、**親から外れ・セッションも別の** `sleep` を 1 つ置いた（プロセスグループで止める作りなら残る物）
- s1（ターンを最後まで通す）:
  - init・返事・`result: success num_turns=1`。scope の中で 1 ターン通る
  - ターンの後: `claude` は終わったが、scope は `active running` のまま。中身は `sleep` 1 つ（ppid は user manager）
  - `systemctl --user stop san-probe-child1.scope` → rc=0、`kill -0 <sleep の PID>` は失敗（消えた）、scope は `inactive dead`
- s2（ターンの途中で止める）:
  - init を受けた時の scope: `active running`・`TasksCurrent=31`
  - その場で `systemctl --user stop san-probe-child2.scope` → 0.8 秒後に `inactive dead`
  - SDK 側: `query` が `Claude Code process exited with code 143` で投げた。記録の .jsonl（38 行）は残った
- 設計への意味: §8.1 の「一時 unit の中で起こし、unit ごと止める」はそのまま作れる【確】。ただし **ターンが終わっても、子が置いて行った物で scope が残る**ので、ターンの終わりにも scope を止める（または `--collect` と止める処理を必ず通す）

## 3. `canUseTool` を 20 分待たせてから許可して通るか — **通った**

- 手順: `systemd-run --user --unit=san-probe-perm1 --wait --pipe --collect -p RuntimeMaxSec=1500 -- node scripts/probe/claude-runtime.ts --label p1 --cwd <probe-dir> --hold-permission-min 20 --prompt "Write ツールで probe.txt に ok と書いて、1 行で返事して"`。`permissionMode: "default"` と `canUseTool`（最初の呼び出しで 20 分 `setTimeout` してから `allow`）。待ちは 1 回だけ
- 出力の要点:
  - +1.7s: `tool_use Write` → `system/permission_denied`（`canUseTool` は呼ばれない）。記録の tool_result は「`~/.claude` の jobs フォルダの中は書けない」。**`~/.claude/jobs/` の下は設定で許しても書けない守られた場所**で、cwd の選び方の誤り（項目 4 の置き場の指定による）
  - +4.6s: モデルが代わりに `tool_use Bash`（`echo "$CLAUDE_JOB_DIR"`）→ `canUseTool: Bash を受けた。20 分待たせる`
  - +1204.6s: `20 分たった。許可を返す` → +1206.1s に Bash が走り（tool_result は is_error=false）、返事が来て `result: subtype=success is_error=false num_turns=3 duration_ms=1205877`
  - unit: `Service runtime: 20min 6.950s`・`CPU time consumed: 7.046s`・`Memory peak: 304.2M`。待ちの間に CLI 側の時間切れ・エラーは出なかった
- 設計への意味: §5.4 の「時間切れ（既定 15 分）は拒否」は、SDK・CLI の側の上限ではなく **Server の側で決める値**にできる【確: 20 分は待てる】（型のコメントにも "permission prompts have no park deadline" と在る）。作業フォルダは `~/.claude` の下に置かない（jobs の下は書けない）

## 4. 未登録の空フォルダを cwd にして、信頼の確認で止まらないか — **通った**

- 手順: 項目 1 と同じ試し（t1）。`<probe-dir>` は空（`ls -A` が 0 件）で、`~/.claude.json` の `projects` に自身も先祖も信頼済みとして無い
- 出力の要点: init の `cwd` が指定どおり、返事まで 1.2 秒、`result: success`。確認待ちで止まる事は無かった。ターンの後も `~/.claude.json` の `projects` にこのフォルダは**載っていない**（SDK の実行は信頼を記録しない）
- 設計への意味: §5.1 の「信頼の確認（tmux でキーを送る）は要らなくなる」【確】。その分、未登録のフォルダの hooks・`.mcp.json` も確認なしで読まれるので、§5.3 の「登録済みのプロジェクトでしか起こさない」が守りの本体になる

## 5. `resume` は同じ記録への追記か、複製か — **同じ記録への追記**

- 手順: t1 の session id をファイルに書き、t2 で `resume` に渡して「1 行で返事して: さっき私は何と言った？」
- 出力の要点:
  - 前: `.jsonl` 1 個（`a7b6087d…` 44 行）
  - t2 の init と result の session id: t1 と同じ `a7b6087d…`（ファイルどうしを `cmp` して一致）
  - 後: `.jsonl` 1 個（`a7b6087d…` 58 行）。新しいファイルはできず、同じファイルに 14 行足された
  - 返事は「「1 行で返事して: こんにちは」と言いました。」で、前の会話を読めている
- 設計への意味: §5.2 の 4 は【確: 追記】。会話の ID はターンをまたいで変わらないので、台帳の「基盤の会話の ID は一意」をそのまま使える。同じ ID を 2 か所で同時に再開すると同じファイルに書き合うので、§5.2 の 2 の借りる仕組みは要る

## 未確認

- 項目 2 で止めた後のセッション（s2）を `resume` で続けられるか（利用枠を抑えるため試していない）
- `canUseTool` の待ちの上限そのもの（20 分の 1 回だけ。それより長い待ちは試していない）
- 項目 3 で、待ちの後に Write（cwd の中の編集）を許可して書けるか（cwd を `~/.claude/jobs/` の下に置いたため Write は `canUseTool` の前に断られ、許可したのは Bash だった）
