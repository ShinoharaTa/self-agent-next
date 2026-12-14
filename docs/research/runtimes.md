# 実行基盤の調べ: サブスクの範囲で、自作の常駐アプリから何を回せるか

- 調べた日: 2026-12-12
- 何のために: 個人用エージェント（オーナー 1 人用。Linux の N100 ヘッドレスサーバーと、Mac のサーバーモード）を作り直すにあたり、複数の実行基盤を **API の従量課金ではなくサブスクの枠** で回せるか、どの口で繋ぐかを決める材料にする
- 読んだ物: 公式の文書・規約・公式リポジトリ（出典は §9）。この機械に入っている `claude` 2.1.346・`codex-cli` 0.177.3 の `--help` と、`~/workspace/self-agent` の `node_modules` の型定義・`docs/plan/personas-web-antigravity.md`・`docs/research/a2a_protocol.md`
- 動かした物: `--help`・`--version`・`claude auth status --text`・`codex login status` だけ。モデルを呼ぶ実行は 1 回もしていない。`agy` はこの機械に入っていない
- **Mac での実機確認はしていない（この環境ではできない）。Mac に関する記述は全部、文書からの読みで【未確認】**

## 印の意味

- 【確認済み】= 公式の文書・規約の原文、またはこの機械の出力で確かめた
- 【要約経由】= 公式のページを取得したが、取得の道具が要約して返した。短い引用は原文のはずだが、前後の文脈は自分の目で読めていない。規約として頼る前に原文を開き直すこと
- 【推測】= 読んだ物からの見立て
- 【未確認】= 確かめられなかった

## 0. 結論（先に）

| 基盤 | サブスクで自作の常駐アプリから回せるか | 一言 |
|---|---|---|
| Claude Code / Agent SDK | **可（個人利用の範囲で）** | 公式が「Agent SDK と `claude -p` はプランの枠から引く」と明記。第三者に配る・他人の分を回すのは不可 |
| OpenAI Codex | **可（個人・ローカルの範囲で）** | `codex exec` は保存済みの ChatGPT サインインをそのまま使う。公式の推しは API キー。商用・ホスティングは不可 |
| Google Antigravity (`agy`) | **可（規約が改まり、ヘッドレスと「他のハーネスからの下請け」が明記で許可）** | 旧設計書 §1.3 が前提にした「違反・サポート外」は今の規約の文面と合わない。実測（AG0）は未実施 |
| Gemini CLI | **不可（個人のサブスクでは）** | 2026-06-18 に個人向けの提供を終了。API キーでだけ残る |
| Grok Build (`grok`) | **可（SuperGrok / X Premium+ の契約が前提）** | 公式が自動化・オーケストレーションを用途に挙げる。規約の原文と枠の検知は未確認（§10。2026-12-13 追記） |
| OpenCode | **裏側による** | 第三者のハーネス。ChatGPT・Copilot などのサインインで動く。Claude を通すのは使わない（§10） |

推薦は §8。基盤の順番は §10.4（2026-12-13 に更新）。

---

## 1. Claude Code / Claude Agent SDK

### 1.1 公式に許された使い方

【確認済み】サポート記事「Use the Claude Agent SDK with your Claude plan」（ページの日付 2026-10-30）:

- 2026-06-15 の更新: 予告していた「Agent SDK の利用を別枠（月ごとのクレジット）に分ける」変更は **止めた**。原文: "We've paused the previously-announced changes to Claude Agent SDK usage."
- プランでサインインして Agent SDK・`claude -p` を使うと、原文: "still draw from your subscription limits."
- 2026-10-07 の更新: Max・Ultra・Team に月ごとの API クレジットが付いた。これは **Console の API キー** で使う分に当たる（サブスクのサインインの枠とは別）

【確認済み】`legal-and-compliance`（Claude Code の公式文書）:

> Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK.

> OAuth authentication is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications.

> Developers building products or services that interact with Claude's capabilities, including those using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider. Anthropic does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover, developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow.

> Nor does it prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription

【確認済み】Agent SDK の概要ページの注記:

> Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.

【要約経由】Consumer Terms（発効 2025-10-08）§3 の 7: 自動の手段（bot・script）でのアクセスを禁じるが、例外として "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it"。§2: "You may not share your Account login information, Anthropic API key, or Account credentials with anyone else."

**読み（【推測】）**

- オーナーが自分のサブスクで、自分の機械の、改変していない `claude` バイナリ（Agent SDK はこのバイナリを起こす図書館）を自作のアプリから回す事は、「ordinary, individual usage of Claude Code and the Agent SDK」と、サポート記事の「プランの枠から引く」に当たる。禁じられているのは (a) 他人にサインインを提供する (b) 他人の分を自分の資格情報で回す (c) 資格情報を集める・預かる・中継する、の 3 つ
- **線を越える所**: 作り直した物を npm などで配り、「Claude のサブスクで動きます」と謳うと、「third party developers が自分の製品に claude.ai login を offer する」に近づく。各利用者が自分で `claude` に公式の流れでサインインする形なら最後の引用（"Nor does it prevent…"）に当たる見込みだが、Agent SDK の注記は「SDK で作った agent を含む」と書いており、**配布するなら灰色**。個人用に留めるなら白
- 「ordinary」の量の線は書かれていない。24 時間回し続ける使い方がどこから「普通でない」かは【未確認】。公式は "may do so without prior notice" で措置を取ると書いている

### 1.2 認証方式

| 方式 | 何が出来るか | 寿命 | 印 |
|---|---|---|---|
| `/login`・`claude auth login`（サブスクの OAuth） | 全部（Remote Control・claude.ai のコネクタを含む） | 期限が在る。使っても延びない。`claude auth status --text` の `Sign-in ends:` 行で分かる | 確認済み |
| `claude setup-token` → `CLAUDE_CODE_OAUTH_TOKEN` | サブスクの枠でモデルを呼べる。**Remote Control と claude.ai のコネクタは使えない**。ローカルの MCP は使える | 1 年。どこにも保存されない（自分で環境変数に置く） | 確認済み |
| `ANTHROPIC_API_KEY` | 従量課金（サブスクの枠ではない）。環境に在ると **サブスクより優先される**（`-p` では常に使う） | — | 確認済み |

- 【確認済み】置き場: Linux は `~/.claude/.credentials.json`（0600）。macOS は Keychain。**Keychain が書けないとき（SSH のセッションで鍵が閉じている等）は `~/.claude/.credentials.json` に退避する**と公式に在る
- 【確認済み】この機械の今: `Sign-in ends: between 2027-01-06 and 2027-01-09`。原文: "Using Claude Code doesn't extend the login." **常駐アプリは、約 1 か月ごとにブラウザでの再サインインが要る**（今の期限からの見立て。周期そのものは【推測】）。期限まで 10 日を切ると `claude -p`（text 出力）が stderr に `Warning: this sign-in` を出す
- 【確認済み】`CLAUDE_CONFIG_DIR` でアカウントごとに設定・履歴・サインインを分けられる
- 【確認済み】優先順位: クラウド → `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → `apiKeyHelper` → `CLAUDE_CODE_OAUTH_TOKEN` → profile → `/login` の OAuth

**罠（【確認済み】）**: `--bare` は **サブスクのサインインも `CLAUDE_CODE_OAUTH_TOKEN` も読まない**（API キー専用）。そして公式は "`--bare` is the recommended mode for scripted and SDK calls that don't need hooks, and will become the default for `-p` in a future release." と書いている。**`claude -p` を素で呼ぶ作りは、将来の版でサブスクが効かなくなる恐れが在る**。Agent SDK の側の既定がどうなるかは【未確認】

### 1.3 非対話・ストリーム出力

| 口 | 中身 | 印 |
|---|---|---|
| `claude -p` | `--output-format text / json / stream-json`。`stream-json` は 1 行 1 JSON。`--verbose --include-partial-messages` でトークン単位。`--input-format stream-json` で 1 プロセス複数ターン。`--json-schema` で形を縛れる。exit 0 = 成功。SIGTERM は 143（ターンは未完で残る）、SIGINT はターンを終わらせる | 確認済み |
| Agent SDK（TypeScript / Python） | `claude` のバイナリを起こす図書館。`query()` が `SDKMessage` を流す。`canUseTool`（許可の呼び戻し）・hooks の呼び戻し・自前の MCP（プロセス内）・`interrupt()`・`sessionStore` が在る。**CLI に無いのはこの「プロセス内の呼び戻し」**。公式: 他の言語からは `claude -p --output-format json` を下請けに起こせ | 確認済み |
| `claude --bg "<prompt>"` | 背景のセッション（supervisor が持つ）。`-p` とは組めない。`claude agents --json` が「外から状態を読む、支えの在る唯一の道」。状態は `working / blocked / done / failed / stopped`。`claude logs / attach / stop / respawn / rm`。**シェルからメッセージを送るコマンドは文書に無い**。研究プレビュー。放置約 1 時間でプロセスは止まる（会話は残る） | 確認済み |
| Remote Control | `claude remote-control`（サーバーモード。`--spawn same-dir / worktree / session`、`--capacity` 既定 32）。claude.ai/code と公式のモバイルアプリから繋ぐための物で、**自作のアプリが繋ぐ口ではない**。サブスクの `/login` 必須（API キー・`setup-token` は不可）。ネットが約 10 分切れるとサーバーは終わる | 確認済み |
| hooks | 設定ファイルの hooks は `-p` でも走る（`--bare` では走らない）。`-p` は **信頼していないフォルダでも、確認なしで** そのプロジェクトの hooks と `.mcp.json` を読む（公式の警告） | 確認済み |

**CLI と SDK の違いの要点**: 出てくるイベントは同じ系統（SDK は CLI の `stream-json` を包んでいる）。SDK だけが持つのは、許可の呼び戻し・プロセス内の MCP の道具・hooks の関数・`sessionStore`・`listSessions()` などの補助。今の self-agent は SDK（`SdkAgentRunner`、入っている版は 0.3.286）を使っている【確認済み: コード】。

### 1.4 セッション継続

【確認済み】

- `--resume <id>`（SDK は `resume`）・`--continue`（SDK は `continue: true`）・fork（`forkSession`）。id は `result` と `system/init` に入る
- 置き場: `~/.claude/projects/<cwd を - に置き換えた名前>/<id>.jsonl`。v2.1.223 から、**どの作業フォルダからでも id で引ける**（同じ機械の中だけ）
- 機械をまたぐには `sessionStore` を付けるか、`.jsonl` を運ぶ。公式自身が「resume に頼らず、結果をアプリの状態として持ち、新しい会話に渡す方が丈夫な事が多い」と書いている
- TypeScript の V2 のセッション API（`createSession()`）は SDK 0.3.142 で消えた

### 1.5 利用枠の上限の検知

- 【確認済み: 型定義 `sdk.d.ts` 0.3.286】`SDKRateLimitEvent`（`type: 'rate_limit_event'`）。`rate_limit_info` に `status: 'allowed' | 'allowed_warning' | 'rejected'`、`resetsAt?`、`rateLimitType?: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | 'seven_day_overage_included' | 'overage'`、`utilization?`、overage の項目。コメントは "Rate limit information for claude.ai subscription users."
- 【確認済み】`stream-json` の `system/api_retry`。`error` の種類に `rate_limit`・`authentication_failed`・`billing_error`・`overloaded` など
- 【未確認】`resetsAt` の単位（秒か ms か）は型にもコメントにも無い。今の self-agent は両方を受ける作り（`src/agent/sdk-runner.ts:138`）。公式の TypeScript の参照ページに `SDKRateLimitEvent` の説明が在るかは読めていない
- 【推測】`utilization` は `allowed` のときは省かれる事が多い（第三者の報告）。残量を常に知る公式の口は見つからなかった

### 1.6 Linux・Mac

- Linux x86_64: 【確認済み】この機械で 2.1.346 が動いている
- macOS: 【未確認】。文書上の差は、資格情報が Keychain に入る事と、SSH では Keychain が閉じていてファイルに退避する事。launchd から起こしたプロセスが Keychain を読めるかは実機で見る必要が在る

### 1.7 確認できなかった点

- 「ordinary, individual usage」の量の線。常駐・並列をどこまで許すか
- `--bare` が `-p` の既定になる時期と、そのとき Agent SDK がサブスクを読み続けるか
- サインインの期限の正確な周期
- Consumer Terms の原文の全体（要約経由でしか読めていない）

---

## 2. OpenAI Codex（CLI / `codex exec` / SDK / app-server）

### 2.1 公式に許された使い方

【要約経由】認証のページ:

- 2 つのサインイン: "Sign in with ChatGPT for subscription access" と API キー（従量）。"When you sign in with an API key, Codex uses standard API pricing instead of included ChatGPT plan credits."
- 自動化には API キーが推し: "API keys are still the recommended default for automation."（非対話のページも同じ向き: "API keys are the right default for automation because they are simpler to provision and rotate."）
- ChatGPT のアカウントで自動化を回す道も、別の進んだ手引きとして在る: "Use this path only if you specifically need to run as your Codex account." "Do not use this workflow for public or open-source repositories."
- "Don't expose Codex execution in untrusted or public environments."

【要約経由】app-server のページ:

> App-server authentication has never been permitted for commercial or hosted services.

- app-server の認証の上に作ったアプリは動き続けるが、公式は「Sign in with ChatGPT」（参加アプリが利用者のプランの枠を使う、別の仕組み。開発者向けは developers.openai.com/siwc）への移行を勧めている

【要約経由】利用規約（ROW 版。発効 2026-01-01）: "Automatically or programmatically extract data or Output" の禁止、"You may not share your account credentials or make your account available to anyone else."、"circumvent any rate limits or restrictions" の禁止。

**読み（【推測】）**: 個人が自分の機械で、公式の `codex` を自分の ChatGPT サインインで `codex exec` として回す事は、公式の機能そのもの（"`codex exec` reuses saved CLI authentication by default."）。商用・ホスティング・他人に使わせる事が線の外。「programmatically extract Output」は、公式が用意した非対話の口を使う限り当たらないと読むが、**OpenAI は Anthropic のような「個人利用なら可」の明文を出していない**。推しが API キーである事は変わらない。

### 2.2 認証方式

| 方式 | 中身 | 印 |
|---|---|---|
| ChatGPT サインイン（ブラウザ） | 既定。資格情報は `~/.codex/auth.json`（平文）か OS の資格情報の置き場。`CODEX_HOME` で場所を変えられる | 要約経由 |
| デバイスコード | `codex login --device-auth`（beta）。個人アカウントは ChatGPT のセキュリティ設定で有効にする。ヘッドレス向け | 要約経由 / `--help` で旗は確認済み |
| `auth.json` を運ぶ | 公式が明記: ブラウザの在る機械でサインインし、`~/.codex/auth.json` をヘッドレスの機械に写してよい。"treat `~/.codex/auth.json` like a password" | 要約経由 |
| アクセストークン（`CODEX_ACCESS_TOKEN`・`codex login --with-access-token`） | **Business・Enterprise のワークスペースだけ**。個人の Plus / Pro は対象と書かれていない | 要約経由 |
| API キー（`CODEX_API_KEY`） | 従量。"API-key sessions use separate API pricing, not your ChatGPT allowance." | 要約経由 |

【確認済み】この機械の今: `codex login status` は `Logged in using ChatGPT`。

### 2.3 非対話・ストリーム出力

| 口 | 中身 | 印 |
|---|---|---|
| `codex exec` | 非対話。既定は読み取り専用の sandbox。`--json`（JSONL。イベントは `thread.started`・`turn.started`・`turn.completed`・`turn.failed`・`item.*`・`error`）、`-o / --output-last-message <FILE>`、`--output-schema <FILE>`、`--ephemeral`、`--skip-git-repo-check`、`-s read-only / workspace-write / danger-full-access`、`-C <DIR>`、`-m <MODEL>` | 文書は要約経由。旗は `--help` で確認済み |
| Codex SDK | TypeScript `@openai/codex-sdk`（Node 18 以上・サーバー側専用）と Python `openai-codex`（3.10 以上）。Python は "controls the local Codex app-server over JSON-RPC"。配布物は Codex CLI を固定の版で同梱。TypeScript 版の起こし方と、SDK の認証の説明はページに無い | 要約経由 / 一部未確認 |
| app-server | `codex app-server`（`--help` では **[experimental]**）。JSON-RPC 2.0。既定は stdio（JSONL）。WebSocket は "experimental and unsupported" で、ループバック以外は既定で無認証。`initialize` → `thread/start`・`thread/resume`・`turn/start`、`item/started`・`item/agentMessage/delta`・`item/completed`・`turn/completed`。認証は `account/login/start`（`chatgpt`・`chatgptDeviceCode`・`apiKey`・実験の `chatgptAuthTokens`） | 要約経由 / 旗は確認済み |
| MCP サーバーモード | **消えた**。"The `codex mcp-server` command and standalone `codex-mcp-server` binary have been removed." 移行先は app-server | 要約経由。`codex --help` にも `mcp-server` は無い（確認済み） |

### 2.4 セッション継続

- 【確認済み: `--help`】`codex exec resume <SESSION_ID>`・`--last`、`codex exec fork`
- 【要約経由】SDK は `codex.resumeThread(threadId)`（TS）・`codex.thread_resume(id)`（Python）。app-server は `thread/resume`
- 【未確認】別の作業フォルダから id で続けられるか。会話の本体の置き場と保存の期間

### 2.5 利用枠の上限の検知

- 【要約経由】app-server: `account/rateLimits/read` と、通知 `account/rateLimits/updated`。項目は `usedPercent`・`windowDurationMins`・`resetsAt`（Unix 秒）・`credits`。**3 基盤の中で、残量を機械的に読める公式の口が一番はっきりしている**
- 【要約経由】`codex exec --json` では `turn.failed`・`error` が出るが、枠切れのときの中身は文書に無い【未確認】
- 【要約経由】プラン: Plus は 5 時間ごとの枠、Pro は "currently have no five-hour limit"、週の上限は "may also apply"。ローカルとクラウドは同じ枠を分け合う。枠に当たっても、そのターンは続けられる（"subject to fair use limits"）。確認は `/status`（対話）と https://chatgpt.com/codex/settings/usage
- 料金（価格のページ。要約経由）: Plus $20/月、Pro は $100/月から

### 2.6 Linux・Mac

- Linux x86_64: 【確認済み】0.177.3 が入っていて `--help` は動く（モデルを呼ぶ実行は未実施）
- macOS: 【未確認】

### 2.7 確認できなかった点

- 個人の Plus / Pro で常駐の自動化を回す事への、明文の可否（公式は API キーを推すだけで、禁止とも許可とも書いていない）
- TypeScript SDK が ChatGPT サインインを使うか（CLI を同梱するので使う見込み【推測】）
- `auth.json` の更新（refresh）が、長く動かしっぱなしのプロセスと、たまに起こす `codex exec` の両方で衝突しないか
- 枠切れのときの `codex exec --json` の出方

---

## 3. Google Antigravity と `agy`

### 3.1 公式に許された使い方（**旧設計書の前提から変わった**）

【要約経由】規約 https://antigravity.google/terms §6（ページに更新日の表示は無い）。禁じる事:

> (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users.

許す事:

> However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol) calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted.

違反のとき:

> Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

【要約経由】FAQ も同じ向き: "running the unmodified Antigravity CLI in headless mode (`agy -p`)" と "calling it as a tool or subagent from another harness" は可。"repurposing the Antigravity harness as a raw model proxy for an external agent loop" は不可。

**旧設計書との食い違い（重要）**: `~/workspace/self-agent/docs/plan/personas-web-antigravity.md` §1.3 は、2026-11-28 より前に読んだ版として「Google が出していない道具で入る事は違反」「`agy` を他のエージェントやアプリの中に包む事は個人向けプランではサポートしない」と記し、オーナーが危なさを受け入れた形になっている（同書自身が「今回は読み直していない」と注記）。**今日読んだ規約と FAQ の文面は、ヘッドレス・ACP 経由の別 UI・他のハーネスからの下請けを明記で許している。** 改定の日付は公式のページからは分からなかった【未確認】（InfoWorld・The New Stack が改定を報じているが、二次情報で、本文も取得できていない）。公式フォーラムには旧い解釈の回答（「他社のエージェントから包むのは不可」）が残っていて、互いに食い違う。**頼るのは規約の原文**。

**線を越える所（【推測】）**: (b) の「raw model proxy」。`agy` を「プロンプトを入れたら文が返るだけの、モデルの口」として、自作のエージェントループの推論の裏側に使うと当たる。`agy` 自身のエージェント（道具・許可・会話）をそのまま動かし、こちらは話題を渡して結果を受ける形なら「tool or subagent from another harness」に当たる。**道具を全部塞いで文だけ返させる使い方は、(b) に寄る**。旧設計書の「調べ物・相談だけ、空の作業フォルダ」は、`agy` の検索や読みの道具を生かす限り下請けの形に入ると読むが、灰色が残る。

### 3.2 認証方式

- 【確認済み: 旧設計書 §4.2 が公式から起こした事実 + 今日のヘッドレスのページ】Google アカウントのサインイン（ブラウザ。SSH では URL を出し、別の機械で開いてコードを貼る）。ヘッドレスは保存済みの資格情報を使い、無ければ `authentication required` の誤りで終わる（固まらない）
- 資格情報の置き場: 旧設計書は「OS の鍵束（Linux は Secret Service / D-Bus、macOS は Keychain）」と公式から起こしている。今日の検索では第三者の手引きが `~/.gemini/antigravity-cli/credentials.enc` と書いていた（二次情報）。**どちらが今の版の動きかは【未確認】**。この機械には鍵束が無い（旧設計書 §4.4）ので、実測（AG0）の最初の関門
- API キーでの `agy` の認証は、公式の文書では見つからなかった【未確認】

### 3.3 非対話・ストリーム出力

【要約経由（今日）+ 旧設計書 §4.2 と一致】

- `agy -p`（`--print`・`--prompt`）。返事は stdout、診断は stderr
- `--output-format text / json / stream-json`。`stream-json` は `init`（`cwd`・`tools`・`permission_mode`）・`step_update`（`step_index`・`state`・`step_type`・`text_delta`・`tool_name`・`usage`）・`result`（`conversation_id`・`status`・`response`・`duration_seconds`・`num_turns`・`usage`）
- `--input-format stream-json` で 1 プロセス複数ターン（`--output-format stream-json` が要る）
- `--json-schema`・`--model <slug>`・`--effort`・`--agent`・`--print-timeout`（既定は無制限）・`--sandbox`・`--dangerously-skip-permissions`
- 得られない許可は「やんわり拒否」で続行し、exit 0
- `status`: `SUCCESS / ERROR / CANCELED / INTERRUPTED / INVALID / WAITING / RUNNING`
- ACP: `agy acp`（JSON-RPC を stdin / stdout で。`agy acp --login`。エディタが下請けとして起こす想定）

【未確認・二次情報】公式リポジトリの issue（`google-antigravity/antigravity-cli#318`）に「stdout が端末でないと `agy -p` が固まる」という報告が在り、回避用の第三者パッケージ（`agy-headless-bridge`）まで出ている。issue の本文は読めていない。**下請けとして起こす作りに直に効くので、AG0 で最初に見る**。

### 3.4 セッション継続

- 【要約経由】既定では前を覚えない。`--conversation <id>` か `--continue`（その作業フォルダの最後の会話）
- 【未確認】別のフォルダから id で続けられるか、知らない id のときの出方、会話の本体の置き場

### 3.5 利用枠の上限の検知

- 【要約経由】プラン: 無料・Plus は週ごと。Pro は 5 時間ごとに戻り、週の上限まで。Ultra は最も多い。AI クレジットの超過利用は設定（Never / Always）。CLI とアプリが同じ枠かは、プランのページに書かれていない【未確認】
- 【確認済み: 旧設計書】`settings.json` の `useG1Credits` の既定は `false`。残りは `/usage`（`agy -p "/usage"` として別に呼ぶ）
- **枠が尽きたときに何が返るかは、公式の文書に無い【未確認】**。機械的に読める残量の口も見つからなかった。3 基盤の中で一番弱い
- Google AI Pro / Ultra の月額は、今回は公式で確かめていない【未確認】

### 3.6 Linux・Mac

- Linux x86_64: 対象と文書に在る（旧設計書）。**この機械には入っていない。動かしていない**。sandbox は特権なしの user namespace が要り、Ubuntu 24.04 の AppArmor の既定では使えない見込み【推測】
- macOS: 【未確認】

### 3.7 確認できなかった点

- 規約の改定日と、旧い FAQ（「サポートしない」）が今どこにも残っていないか
- 鍵束の無いサーバーでの資格情報の置き場
- 端末でない stdout での固まり（issue #318）が今の版で直っているか
- 枠切れ・サインイン切れの実際の出方

---

## 4. ほかの候補（1 行ずつ）

- **Gemini CLI**: 【要約経由: Google Developers Blog 2026-05-19】個人向け（Google AI Pro / Ultra・無料）は 2026-06-18 に提供終了。"Gemini CLI will remain accessible via paid Gemini and Gemini Enterprise Agent Platform API keys." → サブスクでは使えない。対象外
- **GitHub Copilot CLI**: ACP を素で話す（`copilot --acp --stdio`。公開プレビュー）と ACP の一覧に在る。サブスクでの自動化の規約は読んでいない【未確認】
- **OpenCode**: 自身はモデルを持たない第三者のハーネス。2026-12-13 に調べ直した（§10.2）。この機械の `claude` を起こす口が出来ているが、Claude を通す使い方は採らない
- **Grok Build**: xAI の公式の CLI。§10.1
- **Claude Managed Agents / Claude API 直叩き**: API キーの従量。サブスクの範囲という目的から外れる。Max・Ultra に付いた月ごとの API クレジット（§1.1）で少量なら賄える可能性は在る【未確認: 額】

---

## 5. 外部サービス連携（Google Calendar など）の線引きの材料

### 5.1 claude.ai のコネクタを、Claude Code / Agent SDK のセッションから使えるか

【確認済み: `mcp.md`】

- 使える。原文: "If you've logged into Claude Code with a claude.ai account, MCP servers you've added in claude.ai, known as connectors, are automatically available in Claude Code"
- 届き方の表: "Terminal, VS Code, JetBrains, and **Agent SDK** sessions | Claude Code fetches them from claude.ai"。`claude -p`・Agent SDK のセッションでも届く（優先順位の節に "In `claude -p`, Agent SDK, and VS Code sessions, connectors rank above plugin-provided servers."）
- 【確認済み: この調べ物自体が Agent SDK の下請けのセッションで、`claude.ai Claude Docs` のコネクタが届いている】
- **条件**: サブスクの `/login` の OAuth が要る。**`setup-token`（`CLAUDE_CODE_OAUTH_TOKEN`）ではコネクタを取れない**（原文: "It can't establish Remote Control sessions or fetch claude.ai connectors."）。API キー・profile でも不可。`--bare` でも繋がらない
- 止め方: `disableClaudeAiConnectors: true` か `ENABLE_CLAUDEAI_MCP_SERVERS=false`
- Google Calendar のコネクタは全プランで使え、予定の読み・追加・変更・削除・招待への返事が出来る【確認済み: コネクタのページ】。変更系の道具の既定は「Needs approval」。`dontAsk` モードでは、組織が `ask` にしたコネクタの道具は拒否される（個人のアカウントでの既定の許可の効き方は【未確認】）

**MCP として他の基盤に中継できるか**: 【確認済み】出来ない向き。原文: "Some Anthropic-hosted connectors, such as Microsoft 365, Gmail, and Google Calendar, don't support local OAuth from Claude Code because the upstream identity provider only accepts the redirect URL that claude.ai registered." つまり、Gmail・Calendar のコネクタの URL を自分の MCP の設定に書いて、自分で OAuth を通す事は出来ない。コネクタは claude.ai のサインインに紐づいて Anthropic の側から繋がる。Codex や `agy` からは使えない。Claude のセッションを通した場合だけ使える。

**線引き（【推測】）**

| 使い方 | 向き |
|---|---|
| Claude の話題の中で「明日の予定は」と訊く | コネクタで足りる。実装ゼロ |
| アプリ自身が定期的に予定を読む（リマインド・朝のまとめ）。モデルを通さない決まった処理 | コネクタは不向き（毎回モデルのターンが要り、枠を使い、`/login` の期限に引きずられる）。自前で API を叩く |
| Codex・`agy` の話題からも予定を使う | 自前の MCP サーバー（自前の API 呼び出しを包む）を 1 つ持ち、各基盤に同じ物を繋ぐ |

### 5.2 Google Calendar API を自前の道具として直に叩くときの認証

【要約経由: Google の OAuth の文書と、Cloud のヘルプ「Manage OAuth App Audience」】

- 自分の Google Cloud のプロジェクトに OAuth クライアントを作り、refresh token を保存して使う
- **利用者の種類が「External」で公開の状態が「Testing」だと、refresh token は 7 日で切れる**（"issued a refresh token expiring in 7 days"。名前・メール・プロフィールだけの scope は例外）。常駐アプリでは毎週の再同意になるので使えない
- 「In production」に上げると 7 日の期限は外れる。Calendar の scope は確認（verification）の対象で、未確認のアプリは警告の画面が出て、同意できる人数に上限（プロジェクトの生涯で 100 人）が在る。**オーナー 1 人なら上限には当たらない**【推測: 警告の画面を自分で進めば通る。個人利用が確認の免除に当たるかは原文を読めていない】
- ヘルプのページには利用者の種類として **「Personal」**（アプリを作った Google アカウント 1 つだけに限る。"do not require OAuth app verification"、"not subject to the OAuth user cap or 7-day test user token expiration"。後から変えられない）が在ると読めた。**オーナー 1 人用には一番合うが、要約経由でしか読めていないので、Cloud Console の画面で実在を確かめる事**【要約経由・要再確認】
- 「Internal」は Google Workspace の組織が要る
- 1 つのクライアントにつき、1 アカウントの refresh token は 100 個まで。超えると古い物から黙って無効になる
- 費用: Calendar API 自体の課金は無い（既定の割り当ての範囲）【推測: 今回は料金のページを読んでいない】。**新しい外部サービスの契約は増えない。運用コストは 0 円、手間は Google Cloud のプロジェクトを 1 つ持つ事と、失効したときの再同意**

---

## 6. 共通の接続方式（ACP / MCP / A2A）

| 方式 | 何のための物か | Claude | Codex | `agy` | 複数基盤をまとめる用途に |
|---|---|---|---|---|---|
| **ACP**（Agent Client Protocol） | クライアント（エディタ・自作の UI）が、エージェントを下請けとして JSON-RPC で操る。`initialize`・`session/new`・`session/load`（任意の能力）・`session/prompt`・`session/update`（通知）・`session/request_permission`・`session/cancel` | アダプタ経由（`claude-agent-acp`。Agent SDK の上に作った物。Apache-2.0。npm は `@agentclientprotocol/claude-agent-acp`） | アダプタ経由（`codex-acp`） | **素で対応**（`agy acp`）。規約 §6 が ACP 経由の別 UI を明記で許可 | ○ 形は一番合う。ただし 2 つがアダプタ頼み |
| **MCP** | エージェントに道具を足す。エージェントを操る口ではない | 対応（設定・`--mcp-config`・SDK のプロセス内サーバー） | 対応（`codex mcp`）。**Codex 自身を MCP サーバーにする口は消えた** | 対応（規約が MCP サーバーでの拡張を明記） | ◎ **道具の共有**には最適。基盤をまとめる口にはならない |
| **A2A** | 別々に動くエージェント同士が、ネットワーク越しに仕事を頼み合う（Agent Card・Task） | 素の対応は見つからず | 素の対応は見つからず | 見つからず | ✗ 3 つとも第三者のブリッジ頼み。1 台の中の下請けには大げさ |

- 【要約経由】ACP の対応状況は agentclientprotocol.com の一覧から。一覧に Antigravity は載っていないが、Antigravity の公式文書に `agy acp` が在る
- 【未確認】Claude の ACP アダプタの README には認証の説明が無い。サブスクのサインインで動くか・`rate_limit_event` に当たる知らせが ACP の上に出るかは読めていない。**第三者（Zed）が保守する物を挟む事が Anthropic の「第三者の製品」の線にどう当たるか**も灰色（中身は公式の Agent SDK と改変していない `claude` だが、明文は無い）
- 【確認済み】`docs/research/a2a_protocol.md` は 2026-03-14 の物で、冒頭に「WebSearch/WebFetch が制限されていたため、既知の情報に基づく分析」と在る。内部の設計の型（Agent Card・Task の状態）としての参考で、各 CLI の対応状況の根拠にはならない
- 【要約経由】A2A は検索の範囲では、3 社の CLI のどれにも公式のサーバーモードが見つからなかった（第三者のブリッジは複数在る）。各社の更新履歴までは見ていない

---

## 7. 比較表

最適度: ◎ 最適 / ○ 使える / △ 条件つき・弱い / ✗ 不可・不向き

| 項目 | Claude（Agent SDK / `claude -p`） | Codex（`codex exec` / SDK / app-server） | Antigravity（`agy -p` / `agy acp`） |
|---|---|---|---|
| サブスクで自作アプリから回す事の明文 | ◎ 「プランの枠から引く」と明記 | ○ 機能として在る。推しは API キー。個人利用の明文は無い | ○ 規約 §6 がヘッドレス・下請けを明記で許可（要約経由） |
| 認証（ヘッドレスのサーバーで） | ○ `/login`（期限つき）か `setup-token`（1 年） | ◎ デバイスコード、または `auth.json` を写してよいと明記 | △ 鍵束が要る可能性。この機械に鍵束が無い |
| 非対話・ストリーム | ◎ `stream-json`・SDK の型つきイベント | ◎ `--json`（JSONL）・app-server の JSON-RPC | ○ `stream-json`。端末でない stdout で固まる報告が在る（未確認） |
| 1 プロセスで複数ターン | ◎ SDK・`--input-format stream-json` | ○ app-server・SDK | ○ `--input-format stream-json`・ACP |
| 許可の呼び戻し（人に訊く） | ◎ `canUseTool`・hooks | ○ app-server の承認。`exec` は sandbox と自動の審査 | △ ヘッドレスはやんわり拒否だけ。ACP なら `session/request_permission` |
| セッション継続 | ◎ id で、どのフォルダからでも | ○ `exec resume <id>`・`thread/resume` | ○ `--conversation <id>`（細部は未確認） |
| 枠の上限の検知 | ○ `rate_limit_event`（状態・解ける時刻・種類） | ◎ `account/rateLimits/read`・`updated`（使用率・窓・解ける時刻） | ✗ 文書に無い |
| Linux（この機械） | ◎ 動いている | ○ 入っている（実行は未実施） | △ 未導入・未実測 |
| Mac | 未確認 | 未確認 | 未確認 |
| 規約の危なさ | 低（個人用なら）。配布すると灰色 | 低〜中（明文が薄い。商用・ホスティングは明確に不可） | 中（規約は改まったが改定日が不明、旧い解釈が残る、「raw model proxy」の線が曖昧） |
| 違反のときに失う物 | Claude のアカウント（予告なしの措置と明記） | ChatGPT のアカウント【推測】 | Antigravity の利用だけ。Google アカウント全体には及ばないと明記 |
| 追加の運用コスト | 0 円（今のサブスク） | ChatGPT Plus $20/月〜（既に契約が在るなら 0 円） | Google AI Pro / Ultra の月額（額は未確認） |

Grok Build と OpenCode の列は §10.3。

---

## 8. 推薦

### 8.1 基盤の並べ方

**主: Claude Agent SDK（`/login` のサブスク）。副: Codex。試し: `agy`（AG0 の実測を通ったら）。Gemini CLI は対象外。**（2026-12-13: grok と OpenCode を足した順番は §10.4）

- Claude: 明文が一番はっきりしていて、今の実装（`SdkAgentRunner`）と枠切れの検知（`rate_limit_event`）がそのまま使える。認証は **`/login` を選ぶ**（`setup-token` はコネクタと Remote Control を失う）。代わりに、サインインの期限（`claude auth status --text` の `Sign-in ends`）を毎日見て、切れる前に知らせる仕組みを最初から入れる
- Codex: 個人・ローカルで公式の CLI を回す範囲に留める。ヘッドレスのサーバーでの認証が一番素直
- `agy`: 規約は通る見込みに変わったが、鍵束・固まりの報告・枠切れの出方の 3 つが未実測。先に AG0 を 1 回行い、通らなければ見送る

### 8.2 繋ぎ方（3 案）

| 案 | 中身 | メリット | デメリット | 実装コスト | 運用コスト | 最適度 |
|---|---|---|---|---|---|---|
| A. 基盤ごとに素の口 | Claude = Agent SDK、Codex = `codex exec --json`、`agy` = `agy -p --output-format stream-json`。自前の薄い共通の型（start / prompt / イベント / cancel / resume / 枠の知らせ）に揃える | 各社の公式の口だけを使う。第三者のアダプタを挟まない。枠の知らせ・許可の呼び戻しなど基盤ごとの強みを落とさない | アダプタを 3 つ書く。各 CLI の出力の変化に個別に追う | 中（Claude は今の実装を移すだけ。Codex・`agy` は各 1 PR 程度） | 0 円。CLI の更新のたびに出力の形を見る手間 | ◎ |
| B. ACP に一本化 | 3 つとも ACP で話す（Claude・Codex はアダプタ、`agy` は素） | クライアントの実装が 1 つ。基盤を足すのが楽 | Claude・Codex が第三者保守のアダプタ頼み。枠の知らせ・SDK の hooks・プロセス内 MCP を失う恐れ。Claude のアダプタは規約上の位置が灰色 | 中（ACP クライアント 1 つ） | 0 円。アダプタ 2 つの追従待ち | △ |
| C. A を基本に、`agy` だけ ACP | Claude・Codex は A。`agy` は `agy acp`（公式の口。許可の呼び戻しが使える。端末でない stdout の固まりを避けられる可能性） | `agy` の弱点（ヘッドレスの許可・固まり）を公式の口で避ける | 口が 2 種類になる | 中〜やや大 | 0 円 | ○ |

**推薦: 案 A。** 共通の型は ACP の語彙（session / prompt / update / request_permission / cancel）に寄せて作り、後から案 C・B に乗り換えられる形にする。`agy` を入れる段で、AG0 の結果（ヘッドレスが固まるか）を見て、`agy` だけ案 C に替えるかを決める。

道具（Calendar など）の共有は、基盤の繋ぎ方とは別に **自前の MCP サーバーを 1 つ** 持ち、3 基盤に同じ物を繋ぐ（§5.1 の表）。Claude の話題の中での軽い問い合わせには、claude.ai のコネクタを併用してよい。

### 8.3 決まった事 / 決まっていない事

決まった事（この調べで事実として確かめた物）

- Gemini CLI は個人のサブスクでは使えない
- Codex 自身を MCP サーバーにする口は無い（消えた）
- `setup-token` では claude.ai のコネクタと Remote Control は使えない
- claude.ai の Gmail・Calendar のコネクタを、他の基盤に MCP として中継する事は出来ない
- Remote Control と `claude --bg` は、自作のアプリがメッセージを送り込む口としては使えない（公式のアプリ・端末のための物）

決まっていない事

| 何 | 誰が決めるか | 選択肢の案 |
|---|---|---|
| 作り直した物を配るか、個人用に留めるか（Claude の規約の白・灰色を分ける） | オーナー | 個人用に留める（推薦）/ 配るが Claude は API キーを既定にする / 配って各自のサインインに任せる（灰色） |
| Claude の認証を `/login` にするか `setup-token` にするか | オーナー | `/login` + 期限の見張り（推薦。コネクタが使える）/ `setup-token`（1 年放置できるがコネクタ無し） |
| Codex を入れるか（ChatGPT の契約が在るか・明文の薄さを受け入れるか） | オーナー | 入れる（個人・ローカルに限る。推薦）/ 見送る / API キーで入れる（従量） |
| `agy` の実測（AG0）を行うか | オーナー | 行う（鍵束・固まり・枠切れの 3 つを 1 回で見る。推薦）/ 見送る |
| Calendar を自前の MCP で持つか、コネクタだけにするか | オーナー | 自前の MCP + コネクタ併用（推薦）/ コネクタだけ / 自前だけ |
| 繋ぎ方（案 A / B / C） | 設計（spec-writer）が推薦、オーナーが承認 | 案 A（推薦） |

### 8.4 規約上の危なさ（重い順）

1. **Claude: 配布と `--bare`**。個人用なら白だが、配ると「第三者の製品が claude.ai のサインインを提供する」に近づく。加えて `-p` の既定が将来 `--bare`（サブスクを読まない）になると公式が予告している。失う物が一番大きい（主の基盤・予告なしの措置）
2. **Antigravity: 「raw model proxy」の線と、改定日の不明**。規約の文面は許可に変わったが、道具を塞いで文だけ返させる使い方は (b) に寄る。旧い解釈のフォーラムの回答が残っている。失う物は Antigravity の利用だけ
3. **Codex: 明文の薄さ**。公式の推しは API キーで、個人のサブスクでの常駐の自動化を許すとも禁じるとも書いていない。商用・ホスティングは明確に不可。利用規約の「programmatically extract Output」の一般条項が残る

---

## 9. 出典

Anthropic（公式）

- 規約と資格情報の使い方: https://code.claude.com/docs/en/legal-and-compliance
- 認証（`setup-token`・優先順位・置き場・期限）: https://code.claude.com/docs/en/authentication
- 非対話（`claude -p`・`--bare`・`stream-json`）: https://code.claude.com/docs/en/headless
- Agent SDK の概要（第三者への注記）: https://code.claude.com/docs/en/agent-sdk/overview
- Agent SDK のセッション: https://code.claude.com/docs/en/agent-sdk/sessions
- MCP とコネクタ: https://code.claude.com/docs/en/mcp
- Remote Control: https://code.claude.com/docs/en/remote-control
- 背景のセッション（`--bg`・agent view）: https://code.claude.com/docs/en/agent-view
- プランと Agent SDK: https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan
- Consumer Terms: https://www.anthropic.com/legal/consumer-terms
- Google Calendar のコネクタ: https://claude.com/docs/connectors/google/calendar
- 型定義: `~/workspace/self-agent/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`（0.3.286）

OpenAI（公式。`developers.openai.com/codex/*` は `learn.chatgpt.com/docs/*` に転送される）

- 認証: https://learn.chatgpt.com/docs/auth
- 非対話: https://learn.chatgpt.com/docs/non-interactive-mode
- SDK: https://learn.chatgpt.com/docs/codex-sdk
- app-server: https://learn.chatgpt.com/docs/app-server
- MCP サーバーの廃止: https://learn.chatgpt.com/docs/mcp-server
- Sign in with ChatGPT: https://learn.chatgpt.com/docs/sign-in-with-chatgpt
- アクセストークン: https://learn.chatgpt.com/docs/enterprise/access-tokens
- 価格と枠: https://learn.chatgpt.com/docs/pricing
- 利用規約（ROW）: https://openai.com/policies/row-terms-of-use/

Google（公式）

- Antigravity の規約: https://antigravity.google/terms
- FAQ: https://antigravity.google/docs/faq
- ヘッドレス: https://antigravity.google/docs/cli/headless
- ACP: https://antigravity.google/docs/cli/acp
- プラン: https://antigravity.google/docs/plans
- Gemini CLI からの移行: https://developers.googleblog.com/en/an-important-update-transitioning-gemini-cli-to-antigravity-cli/
- OAuth 2.0（refresh token の期限）: https://developers.google.com/identity/protocols/oauth2
- OAuth アプリの利用者の種類: https://support.google.com/cloud/answer/15549945

プロトコル

- ACP の概要: https://agentclientprotocol.com/protocol/overview
- ACP の対応エージェント: https://agentclientprotocol.com/get-started/agents
- Claude の ACP アダプタ: https://github.com/zed-industries/claude-agent-acp

公式でない物（参考。事実の根拠にはしていない）

- Antigravity の規約改定の報道（本文は取得できず）: https://infoworld.com/article/4255695/google-limits-antigravity-bans-to-the-coding-tool-spells-out-banned-agent-setups.html ・ https://thenewstack.io/google-antigravity-orchestration-terms/
- 公式フォーラムの問い（旧い解釈の回答を含む）: https://discuss.ai.google.dev/t/is-using-the-official-agy-cli-through-a-local-mcp-server-with-third-party-ai-agents-permitted/184829
- `agy -p` が固まる報告: https://github.com/google-antigravity/antigravity-cli/issues/318

---

## 10. 追記（2026-12-13）: Grok Build（`grok`）と OpenCode

- 何のために: オーナーの回答「codex・agy・grok に対応。OpenCode もいずれ」を受けて、2 つを同じ観点で調べた
- 読んだ物: 公式リポジトリ `xai-org/grok-build` の利用者向け文書、xAI の公式の告知、OpenCode の公式文書（出典は §10.5）。**すべて取得の道具の要約経由**。この機械には `grok` も `opencode` も入っていない【確認済み: `command -v`】。動かしていない
- 読めなかった物: xAI の利用規約（x.ai/legal）と製品ページ（x.ai/cli）は 403 で取得できなかった

### 10.1 Grok Build（xAI の公式のコーディング CLI。実行ファイルは `grok`）

| 項目 | 中身 | 印 |
|---|---|---|
| 公式か | xAI（文書上の表記は SpaceXAI）の公式。リポジトリは `xai-org/grok-build`、自社の部分は Apache-2.0。導入は `curl -fsSL https://x.ai/cli/install.sh \| bash`（macOS・Linux。ユーザー領域に入るかは【未確認】） | 要約経由 |
| サブスクで使えるか | **可**。公式の告知（2026-05-25）: "Now in early beta for all SuperGrok and X Premium Plus subscribers." X Premium（Plus でない方）は書かれていない。無料で使えるかは【未確認】 | 要約経由 |
| 認証 | `grok login`（既定は `auth.x.ai` の OAuth）。ヘッドレスは `grok login --device-auth`。資格情報は `~/.grok/auth.json`（0600）。**鍵束は要らない**。自動で更新し、期限の無い物は 30 日扱い。更新できなければ再サインインを求める | 要約経由 |
| API キーとの優先 | サインイン済みなら、その方が `XAI_API_KEY` より優先（"the stored session token takes precedence"）。Claude と逆向き。ただし `config.toml` のモデルごとの `api_key` が最優先なので、置かない | 要約経由 |
| 非対話 | `grok -p "<prompt>"`。`--output-format plain / json / streaming-json / streaming-messages-json`。イベントは `text`・`thought`・`tool_call`・`tool_call_update`・`usage`・`plan`・`end`・`error`。exit 0 / 1 / 130 / 143 | 要約経由 |
| セッション継続 | `-r, --resume <ID か題名>`・`-c, --continue`（その作業フォルダの最後）・`-s, --session-id <UUID>`（ID を自分で決めて作る）・`--fork-session` | 要約経由 |
| 許可 | ヘッドレスは `--permission-mode`・`--allow`・`--deny`・`--yolo`。1 件ずつ訊くのは ACP の側（"Tool approvals and other bidirectional flows use the ACP interface (`grok agent`)"） | 要約経由 |
| ACP | `grok agent stdio`（JSON-RPC）と `grok agent serve --bind 127.0.0.1:<port> --secret <token>`（WebSocket）。公式の SDK が TypeScript・Rust・Python・Go・Kotlin に在る。**agy と同じく ACP を素で話す** | 要約経由 |
| 公式に許された使い方 | 告知: "Headless mode (`-p`) allows easily running agents inside scripts and automations." "Grok Build also provides full ACP support to build your own bots and agent orchestration apps." 文書: エージェントモードは "from IDEs, SDKs, eval harnesses, and custom apps" 向け | 要約経由 |
| 枠の上限 | 枠の大きさ・窓・残りの読み方・尽きたときの出方は、読めた文書のどこにも無い | 未確認 |
| 規約 | 消費者向けの利用規約は取得できず、自動化・第三者の道具からの利用についての条項は読めていない。上の告知と文書は機能の説明で、規約ではない | 未確認 |
| Linux・Mac | 両方に配布物が在ると README に在る。この機械では未導入 | 要約経由 / 未確認 |
| 追加の運用コスト | SuperGrok か X Premium+ の月額（額は公式で確かめていない。オーナーが契約しているかも【未確認】） | 未確認 |

**読み（【推測】）**: 公式が「スクリプト・自動化」と「自分のオーケストレーションのアプリを作る」を用途として挙げているので、個人が自分のサインインで公式の `grok` を回す事は想定の内。Codex より明文が厚く、agy より導入の関門（鍵束・固まり）が少ない。弱いのは枠の検知（3 基盤の agy と同じく文書に無い）と、規約の原文を読めていない事。

### 10.2 OpenCode（`opencode`）

| 項目 | 中身 | 印 |
|---|---|---|
| 何か | 自身のモデルを持たない第三者のハーネス。配布元の GitHub の組織は `anomalyco`（旧 `sst`）。導入は `curl -fsSL https://opencode.ai/v2/install \| bash`（`$HOME/.opencode/bin` に入る）か `npm i -g @opencode/cli` | 要約経由 |
| サブスクで動かせる裏側 | **OpenAI**: "Use a ChatGPT Plus or Pro plan instead of an OpenAI API key."（Sign in with ChatGPT。"Usage counts against your plan"）／ **GitHub Copilot**: 端末コードの OAuth ／ **Google**: "Sign in with Google (AI Ultra)"（試行。無償サービスの規約が当たり、Google が入力と出力を記録・人が読むと明記）／ **OpenCode Go**: OpenCode 自身のサブスク（額は未確認）／ **xAI**: サブスクのサインインは載っていない（API キーだけ） | 要約経由 |
| Claude | 「Claude Agent」という口が在る: この機械の `claude`（2.1.248 以上・サインイン済み）を OpenCode が起こし、モデルの呼び出しは Claude Code が行う。ただし **道具と許可は OpenCode の物で、Claude Code の設定・CLAUDE.md・hooks・MCP・skills・memory は読まれない**。サブスクのアカウントを切り替えて回す機能（rotation）も載っている | 要約経由 |
| 非対話 | `opencode run "<prompt>"`（スクリプト・CI 向けと明記）。JSON 出力・再開の旗は、読めたページに無い | 要約経由 / 未確認 |
| サーバー | `opencode serve`（HTTP の API。`POST /api/session`・`POST /api/session/{id}/prompt`・`GET /api/event`・`POST /api/session/{id}/permission/{requestID}/reply`。イベントに `session.usage.updated`）。既定のポートと待ち受け先は資料が食い違う（4096 / 無作為）。`OPENCODE_SERVER_PASSWORD` で Basic 認証 | 要約経由 / 一部未確認 |
| ACP | `opencode acp`（stdin / stdout の JSON-RPC。ACP の版 1。`session/load`・`session/cancel` に対応。ポートは開かない） | 要約経由 |
| 枠の上限 | 裏側ごと。機械的に読める口は読めた範囲に無い | 未確認 |

**読み（【推測】）**
- §4 に書いた「Claude の裏側としては使えない」は、**今は言い切れない**（公式の `claude` を起こす口が出来た）。ただし Claude Code の道具を外して OpenCode の道具で動かす形は、Anthropic の「ordinary use of Claude Code」（§1.1）に収まるか灰色で、アカウントの切り替えは明確に線の外に寄る。**Claude は Agent SDK で直に持つので、OpenCode 経由の Claude は使わない**
- この作り直しでの OpenCode の値打ちは、「公式の CLI を持たない・入れたくない裏側（Copilot・OpenCode Go など）を 1 つの口で足せる」事。Codex・grok・agy は各社の公式の CLI を直に使う方が、規約の上でも枠の検知の上でも筋が良い
- API キーの従量課金しか道が無い、という事は **どちらにも無い**（grok はサブスクのサインイン、OpenCode は ChatGPT・Copilot・Go のサインインが在る）。「従量課金を既定にしない」とは衝突しない

### 10.3 比較表への追加（§7 と同じ項目）

| 項目 | Grok Build（`grok -p` / `grok agent`） | OpenCode（`opencode run` / `serve` / `acp`） |
|---|---|---|
| サブスクで自作アプリから回す事の明文 | ○ 公式の告知が自動化・オーケストレーションを用途に挙げる。規約の原文は未読 | △ ハーネス自体は自由。裏側ごとに各社の規約が当たる |
| 認証（ヘッドレスのサーバーで） | ◎ 端末コード。`~/.grok/auth.json` | ○ 裏側ごと（Copilot は端末コード。ChatGPT の流れは未確認） |
| 非対話・ストリーム | ○ `streaming-json` | ○ `serve` の API とイベント。`run` の JSON は未確認 |
| 1 プロセスで複数ターン | ○ `grok agent`（ACP） | ○ `serve`・`acp` |
| 許可の呼び戻し | ○ ACP の側で。ヘッドレスは規則と `--yolo` | ○ `serve` の permission の口・ACP |
| セッション継続 | ◎ `--resume`・ID を自分で決められる | ○ セッションの API・`session/load` |
| 枠の上限の検知 | ✗ 文書に無い | ✗ 裏側ごと。未確認 |
| Linux（この機械） | △ 未導入・未実測 | △ 未導入・未実測 |
| Mac | 未確認 | 未確認 |
| 規約の危なさ | 中（用途の明記は在るが、規約の原文が未読） | 裏側による。Claude を通すのは灰色〜線の外 |
| 追加の運用コスト | SuperGrok / X Premium+ の月額（額・契約の有無は未確認） | 0 円（ハーネス）+ 使う裏側のサブスク |

### 10.4 基盤の順番（§8.1 の更新）

**Claude（主）→ Codex → grok → agy → OpenCode。** どれも入れる前に、その基盤だけの小さな実測を 1 回行う。

| 順 | 基盤 | この順の理由 |
|---|---|---|
| 1 | Codex | この機械に入っていてサインイン済み。追加の費用が無い |
| 2 | grok | 端末コードのサインイン・ファイルの資格情報・ID を決められる再開と、常駐から扱いやすい条件が揃う。公式が用途を明記。**契約（SuperGrok / X Premium+）が前提** |
| 3 | agy | 鍵束・端末でない stdout の固まり・枠切れの出方の 3 つが未実測（§3.7）。grok で ACP のクライアントを書いていれば、`agy acp` に流用できる |
| 4 | OpenCode | 上の 3 つが公式の CLI で足りる。値打ちが出るのは、それ以外の裏側を足したくなったとき。どのサブスクを通すかを決めてから |

**2026-12-14 の決定**: 使える契約は Claude・ChatGPT・Google（agy）で、grok の契約は無い。実際の順は **Claude → Codex → agy**。grok は契約したら足し、OpenCode は将来。上の表は、契約が揃った場合の順として残す。繋ぎ方は §8.2 の案 A のまま。grok と agy は ACP を素で話すので、この 2 つに限り案 C（ACP で繋ぐ）を実測の結果で選べる。

### 10.5 出典（追記分）

- Grok Build のリポジトリ: https://github.com/xai-org/grok-build
- 認証: https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md
- ヘッドレス: https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/14-headless-mode.md
- エージェントモード（ACP）: https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md
- 公式の告知（2026-05-25）: https://grok.com/news/grok-build-cli
- 取得できなかった物（403）: https://x.ai/cli ・ https://x.ai/legal/terms-of-service
- OpenCode の裏側の一覧: https://opencode.ai/docs/providers/
- OpenCode の Claude Agent: https://opencode.ai/docs/claude-agent/
- OpenCode の ACP: https://opencode.ai/docs/acp/
- OpenCode のサーバーの API: https://opencode.ai/docs/server/
- OpenCode の CLI: https://opencode.ai/docs/cli/
- Google の端末コードの流れで使える scope（Calendar は含まれない）: https://developers.google.com/identity/protocols/oauth2/limited-input-device
- Google の Web サーバー向けの流れ（redirect URI の決まり）: https://developers.google.com/identity/protocols/oauth2/web-server
- Calendar API の scope の一覧: https://developers.google.com/workspace/calendar/api/auth
