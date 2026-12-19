# M1 芯の詳細（台帳・状態・型・API・承認・置き場・分け方）
- 書いた日: 2026-12-15（同日、PR #33 のレビューを受けて改訂）。issue #15。親は #3、実装は #16〜#25。上位は `architecture.md`（以下 arch）、実測は `docs/research/m0-results.md`（以下 m0）
- **何のために**: N100 の 1 台で「頼む → 承認 → 結果」を 1 周させる（#3）。そのために #16〜#25 を、設計の判断を含まない粒度にする
- 印: 【確】= 文書・m0・SDK の型（0.3.346）・この機械の出力で確かめた ／【推】= 見立て ／【未】= 確かめていない（確かめる場所を書く）。決めた事（理由 1 行）は各節の「決め」。依存は足さない: HTTP は `node:http`、SQLite は `node:sqlite`、テストは `node:test`。Agent SDK は #18 で `dependencies` に移す

## 1. 台帳（SQLite。11 表。全部を #16 の移行 `001-m1.sql` 1 本で作る）
共通: `STRICT`・`PRAGMA journal_mode=WAL`・`foreign_keys=ON`・`busy_timeout=5000`。時刻は UTC の ms（INTEGER）。JSON は TEXT。
id は TEXT で `<接頭辞><ms の 36 進 9 桁><乱数 36 進 8 桁>`（`[a-z0-9]` だけ。接頭辞: sv p s t a n d b（起動））。機械をまたいでも衝突しない（M3 でホームに写せる）。
M3 のために `server_id` を projects・sessions・approvals・quotas・notices・audit に持つ。turns・lines は session から辿る（本文はホームに上げない。arch §6.2）。
```
記法: 型の無い列は TEXT ／ int = INTEGER ／ ! = NOT NULL ／ PK = PRIMARY KEY ／ →x = REFERENCES x(id) ／ in(…) = CHECK(列 IN (…))
schema_migrations(version int PK, name !, applied_at int !)
servers(id PK, name !, created_at int !, discord_enabled int ! DEFAULT 0 in(0,1), pin_hash, pin_salt, pin_params, pin_set_at int, pin_fails int ! DEFAULT 0, pin_locked_at int)   -- M1 は自分の 1 行。初回の起動で作る。discord_enabled は止め手の旗（D2a の 002-discord）。pin_* は PIN（D8 の 005-pin。§4.5）
projects(id PK, server_id ! →servers, name !, path !, runtime ! DEFAULT 'claude', policy ! DEFAULT '{}', created_at int !,
  UNIQUE(server_id,name), UNIQUE(server_id,path))                 -- path は realpath 済みの絶対パス。policy は §5.4
sessions(id PK, server_id ! →servers, project_id ! →projects, runtime !, conversation_id, title !, model, effort, prompt_hash, status_at int !, created_at int !,
  status ! DEFAULT 'idle' in('idle','queued','running','waiting_approval','quota_wait','failed','interrupted'))
  -- UNIQUE INDEX(server_id,runtime,conversation_id) WHERE conversation_id IS NOT NULL（arch §5.2-1）／INDEX(server_id,status)
turns(id PK, session_id ! →sessions, status ! in('queued','running','waiting_approval','quota_wait','done','failed','stopped','interrupted','retried'),
  origin ! in('owner','retry'), via !, prompt !, retry_of →turns, attempt int ! DEFAULT 0, retry_due_at int,
  owner_boot, unit, error_kind, error_raw, usage, digest, created_at int !, started_at int, ended_at int)   -- via（発言の入口）: 'web'|'cli'|'discord'|'hand'（§4.1 の入口）。digest = 要約の JSON（D4 の 003-digest。result で終わった時だけ。discord.md §5）
  -- INDEX(session_id,created_at)／INDEX(status)／UNIQUE INDEX(session_id) WHERE status IN ('queued','running','waiting_approval')
lines(seq int PK AUTOINCREMENT, session_id ! →sessions, turn_id →turns, kind ! in('user','assistant','tool','system'), body !, created_at int !)
  -- INDEX(session_id,seq)。追記だけ。user = 発言（ターンを作った時）／assistant = text／tool = tool の Event／system = 停止・中断・枠待ち・承認の結果・MCP の設定の知らせ（§5.7）。body は {text}、tool だけ {call_id,name,summary,ok}
approvals(id PK, server_id ! →servers, session_id ! →sessions, turn_id ! →turns, request_id !, kind ! in('permission','question'),
  tool !, input !, summary !, rule !, danger int ! DEFAULT 0, status ! DEFAULT 'pending' in('pending','allowed','denied','expired','cancelled'),
  answer, expires_at int !, decided_at int, via, device_id →devices, created_at int !, card_message_id, card_content_sha256, kinds, pin_fails int ! DEFAULT 0)
  -- INDEX(status,expires_at)／INDEX(session_id)。rule = 当たった型の名前（§5.3）。kinds = 当たった型の全部の JSON の配列（D4 の 003-digest。質問と古い行は NULL）。via（決めた入口）: 'web'|'cli'|'discord'|'timer'|'system'。card_* は A26（D2a の 002-discord）
quotas(server_id ! →servers, runtime !, account !, window ! DEFAULT '', status ! in('allowed','warning','rejected'), resets_at int, seen_at int !, raw,
  PRIMARY KEY(server_id,runtime,account,window))                  -- account = 設定に書いた名前（メールは持たない）。window = 'five_hour' など（無い基盤は ''）
notices(id PK, server_id ! →servers, kind ! in('approval','question','failed','interrupted','done','signin_expiry','pin'),
  session_id →sessions, turn_id →turns, approval_id →approvals, dedupe_key ! UNIQUE, body !, due_at int, created_at int !,
  handled_at int, sent_at int, send_error)                        -- INDEX(handled_at,due_at,created_at)
devices(id PK, token_hash ! UNIQUE, label !, created_at int !, last_seen_at int, revoked_at int)
audit(seq int PK AUTOINCREMENT, server_id !, at int !, via !, device_id, action !, target !, detail ! DEFAULT '{}')   -- 追記だけ。INDEX(target)
```
- **あなたの番 = `notices` の `handled_at IS NULL` の行**。`dedupe_key` の UNIQUE で「同じ行で 2 度鳴らさない」（T2）を守る。鍵: `approval:<id>` / `turn:<id>:<done|failed|interrupted>` / `signin:<基盤>:<その日>`（日付は設定の時刻帯）。決め: 鳴らした記録（`sent_at`）と片付けた記録の置き場が要るので 1 表にする（arch §3.2 も合わせた）
- **片付く時**: 承認・質問は allowed / denied / cancelled になった時に自動で（cancelled は、ターンの終わりの知らせが代わりに出る）。expired は残り（S4）、`due_at` を NULL にして ［片付ける］で消える ／ done・failed・interrupted はそのセッションに次の発言・［続ける］を送った時か ［片付ける］／ signin_expiry は ［片付ける］
- **移行**: `src/db/migrations/NNN-名前.sql` を番号順に、1 版 = 1 トランザクション。上げる前に `VACUUM INTO` で `ledger.sqlite.v<移行前の版 2 桁>.<UTC の yyyymmddThhmmssZ>.bak` を取る（新規 = 版 0 は取らない。名前に時刻が入るので、同じ版の控えが在っても上書きせず 1 つ増える。同じ秒なら `-2` を付ける。M1 では古い控えを消さない）。失敗したらロールバックして例外（DB は元の版のまま・控えは残る）。プロセスは終了コード 1 で止まり、元の版のコードならそのまま上がる
- M1 で作らない: 借りの表（`turns.owner_boot` で足りる）・イベントの連番の表（§4.3）・プロセス・worktree・タスク・Server のトークン・読み込んだ指示のハッシュ・サインインの状態の表（メモリに持つ。§4.2 A3）

## 2. 状態と移り方
**ターン（9 つ）**。書き手は `core/state.ts` の 1 関数だけ（ターンと `sessions.status` を同じトランザクションで書く）。

| 移り | 何で | 誰が |
|---|---|---|
| （無し）→ queued | 発言・［続ける］・やり直し。生きているターン（queued / running / waiting_approval）が在れば 409 | core/sessions（やり直しは quota/retry が `TurnControl.retry` を呼ぶ） |
| queued → running | 同じプロジェクト（= 同じ cwd）に running / waiting_approval が無い、かつ `QuotaPolicy.blockedUntil` が null（§6）。古い順。`owner_boot`・`unit`・`sessions.prompt_hash` を書く | core/queue（ターンの終わり・起動時・`blockedUntil` の時刻に回す） |
| running → waiting_approval | `Gate.ask` が `pending:true` を返した | core |
| waiting_approval → running | そのターンの待っている答えが 0 になった（許可・拒否・時間切れ。拒否と時間切れは基盤に deny を返し、ターンは続く） | core |
| running / waiting_approval → done | `result`。`usage` を残し、notices に done | core |
| running / waiting_approval → quota_wait | `error(kind=quota)` で、`QuotaPolicy.onQuotaError` が `retryDueAt` を返した | core |
| queued → failed | 順番が来て始める所（core/queue の `start`）が投げた。`error_kind=crashed`・投げた文を残し、notices に failed（1 件が投げても、ほかの順番待ちは回す） | core/queue → core/sessions |
| running / waiting_approval → failed | 上以外の `error`・反復が投げた（子が落ちた）・終わりの Event 無しで終わった。`error_kind`・`error_raw` を残し、notices に failed | core |
| queued / running / waiting_approval / quota_wait → stopped | ［止める］。動いていれば `cancel`（scope を止める）。`error(kind=stopped)` は失敗にしない。知らせは作らない | core/sessions |
| quota_wait → retried | やり直しを放った（新しいターン: origin=retry・`retry_of`・`attempt+1`） | core/sessions（`TurnControl.retry`） |
| quota_wait → stopped | ［やり直さない］、または待ちの間にオーナーが発言した（その発言が新しいターンになる） | core/sessions |
| running / waiting_approval → interrupted | **起動時**: `owner_boot` が今の起動の id と違う。`Scopes.list("san-<自分の server_id>-")` の全部を `stop`。notices に interrupted。自動では続けない（S6） | core/recover |

- **ターンが終わる時の決まり**（done・failed・stopped・interrupted・quota_wait のどれでも。承認待ちの間に子が落ちた・反復が投げた・result が来た場合を含む）: 同じトランザクションで、そのターンの pending の承認を全部 `cancelled`（via=system）にする（`Gate.endTurn`）。その後に scope を止める
- **承認の先勝ち**: 承認の行を決める書き込みは `UPDATE approvals SET status=?, … WHERE id=? AND status='pending'` の 1 文だけ。変わった行が 0 なら負け（答えは 409 `already_decided`、タイマーと `endTurn` は何もしない）。基盤に答えを返すのは勝った側だけ
- `started` の `conversationId` を `sessions.conversation_id` に書く。queued と quota_wait は再起動をまたいで残る
- **［続ける］**は interrupted / failed / stopped のセッションに新しいターンを作る。`conversation_id` が在れば resume して決まった文（「中断した所から続けてください」）を送る。無ければ（`started` の前に止まった）新しい会話として、止まったターンの `prompt` をそのまま送り直す
- `sessions.status` は最後のターンの写し: 無し・done・stopped・retried → idle。ほか（queued・running・waiting_approval・quota_wait・failed・interrupted）は同じ名前

**画面の状態（6 種。S2）**は API が `display` と `detail` で返す（クライアントは導かない）。上から順に当てる。

| display | 条件 | detail |
|---|---|---|
| `your_turn` あなたの番 | そのセッションに未処理の notices が在る | `approval` `question` `expired` `failed` `interrupted` `done` |
| `running` 実行中 | status = running / queued | `running` `queued`（順番待ち） |
| `quota_wait` 利用枠待ち | status = quota_wait | `retry_due_at`（HH:MM ごろ再開） |
| `failed` 失敗 | status = failed / interrupted（知らせを片付けた後） | `failed` `interrupted`（中断） |
| `idle` 待機 | status = idle | — |
| `offline` オフライン | M1 では出さない（値だけ決める。M3） | — |

## 3. 型（`src/runtime/types.ts` と `src/ports.ts`。どちらも #17 が作り、実行時の文を持たない）
決め: arch §2.1 の `start` + `prompt` は `run` 1 つに畳む（作業セッションはターンごとに起こすので、持ち手を持ち回らない。右腕は別プロセスで、この口を使わない）。許可と質問は Event で出し、答えは `answer()` で返す（流れが 1 本なので、偽の台本が 1 列で書け、記録もそのまま取れる）。
### 3.1 `Runtime` と `Event`（`runtime/types.ts`）
```ts
export type RuntimeId = "claude" | "codex" | "agy" | "fake";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type ErrorKind = "quota" | "auth" | "stopped" | "crashed" | "runtime" | "unknown";   // 対応は §3.3
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; modelCalls: number; durationMs: number };
export type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };
export type Probe = { signedIn: boolean; expiresAt: number | null };
export type TurnSpec = {
  turnId: string; sessionId: string; cwd: string; model: string | null; effort: Effort | null;
  conversationId: string | null;   // 在れば再開
  prompt: string;                  // 頭の 1 行（§3.3）を付け終えた文
  env: Record<string, string>;     // Server が足す印（SAN_TURN）
  unit: string;                    // 入れ物の名前（§8）
  judge: (tool: string, input: Record<string, unknown>) => "ask" | "pass";  // san の判定。ask の物は、基盤の側の設定で通る物でも必ず permission_request にする（§5.5 の 8）
};
export type Event =
  | { type: "started"; conversationId: string }
  | { type: "text"; text: string }                                         // 返事の文（メッセージ単位。M1 は 1 字ずつは流さない）
  | { type: "tool"; callId: string; name: string; summary: string; ok: boolean }   // 道具が終わった時に 1 回
  | { type: "permission_request"; requestId: string; tool: string; input: Record<string, unknown>; title?: string }
  | { type: "question"; requestId: string; questions: Question[] }
  | { type: "quota"; status: "allowed" | "warning" | "rejected"; window: string; resetsAt: number | null; raw: unknown }  // resetsAt は ms。window が無い基盤は ""
  | { type: "notice"; kind: "mcp_degraded"; reason: McpDegraded; count: number }   // §5.7。MCP の設定を読めずに MCP 無し（too-big・not-json・not-file・unreadable。count は 0）・一部を落とした（bad-name・bad-shape・too-many。count は数）。始めの前に出る。名前・値は載せない（#50）
  | { type: "result"; conversationId: string; usage: Usage }
  | { type: "error"; kind: ErrorKind; message: string; resetsAt?: number | null; raw: unknown };   // resetsAt は kind=quota のとき（ms）
export type Answer = { requestId: string } & ({ behavior: "allow"; answers?: Record<string, string> } | { behavior: "deny"; message: string });  // answers は question のとき（問いの文 → 答え）
export interface Runtime {
  readonly id: RuntimeId;
  readonly caps: { perCallApproval: boolean; quotaResetTime: boolean };   // 基盤の差。札に 1 行で出す。Codex の exec・agy は false で、permission_request を出さず resetsAt は null
  probe(): Promise<Probe>;                                                 // モデルを呼ばない
  fingerprint(spec: { model: string | null; effort: Effort | null }): string;  // G3。固定の追記 + 道具の定義の版 + モデル + effort の SHA-256
  run(spec: TurnSpec): AsyncIterable<Event>;                               // 1 ターン。最後は result か error のどちらか 1 つ
  answer(turnId: string, answer: Answer): void;
  cancel(turnId: string): Promise<void>;                                   // 入れ物ごと止める。止まった後に解決する
}
```
### 3.2 issue をまたぐ口（`ports.ts`。#18 以降は互いの実装でなく、この型にだけ依る）
```ts
export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): () => void }   // 戻り値は取り消し。本物は lib/clock.ts（#17）
export interface Scopes {                       // 実装は os/scope.ts（#18）。core（#19）は引数で受け、テストでは偽を渡す
  list(prefix: string): Promise<string[]>;      // その接頭辞で生きている unit の名前
  stop(unit: string): Promise<void>;            // 無ければ何もしない
}
export type Policy = { edit_in_cwd?: boolean; bash_allow?: string[]; tools_allow?: string[] };
export type Ask = { turnId: string; sessionId: string; cwd: string; policy: Policy; requestId: string; kind: "permission" | "question"; tool: string; input: Record<string, unknown>; title?: string };
export interface Gate {                         // 実装は approvals/gate.ts（#20）。core のテストでは「全部 deny」の偽
  judge(cwd: string, policy: Policy, tool: string, input: Record<string, unknown>): "ask" | "pass";   // §5.1 の判定（ask と同じ）。core が TurnSpec.judge に束ねて渡す（§5.5 の 8）
  ask(req: Ask): { pending: boolean; answer: Promise<Answer> };                  // pending=false は行を作らずに通した。answer は必ず 1 回だけ解決する
  endTurn(turnId: string): void;                                                 // 残った pending を cancelled にし、answer を deny で解決する
}
export interface QuotaPolicy {                  // 実装は quota/*（#21）。core のテストでは「見ない・塞がない・常に fail」の偽
  seen(runtime: RuntimeId, ev: Extract<Event, { type: "quota" }>): void;         // 枠の行の upsert
  blockedUntil(runtime: RuntimeId): number | null;                               // 塞がっていれば解ける時刻（ms）
  onQuotaError(turn: { id: string; attempt: number }, runtime: RuntimeId, resetsAt: number | null): { retryDueAt: number } | "fail";
}
export interface TurnControl {                  // 実装は core/sessions.ts（#19）。#21 が呼ぶ。ターンを作る・状態を書くのは core の側
  retry(turnId: string): void;                  // quota_wait → retried と、新しいターン（queued）
  stop(turnId: string, via: string): void;      // ［やり直さない］
  pump(): void;                                 // 順番待ちを回す
}
export type BusEvent =                          // プロセス内の出来事。SSE（#23）と知らせ（#22）の元。中身は id だけで、受けた側が台帳から読む
  | { type: "line"; seq: number; sessionId: string }
  | { type: "session"; sessionId: string }                                      // 状態が変わった
  | { type: "turn.ended"; turnId: string; sessionId: string; status: string }   // done・failed・stopped・interrupted・quota_wait・retried
  | { type: "approval"; approvalId: string }                                    // 出来た・決まった
  | { type: "notice.created"; noticeId: string } | { type: "notice.handled"; noticeId: string }
  | { type: "quota"; runtime: RuntimeId; account: string; window: string }
  | { type: "mcp_degraded"; reason: McpDegraded; sessionId: string; turnId: string };   // §5.7。同じ理由で起動中に 1 回。M4 の Discord で知らせに繋ぐ（今は聞き手が無く、SSE・Webhook は流さない。#50）
export interface Bus { emit(e: BusEvent): void; on(fn: (e: BusEvent) => void): () => void }   // 実装は core/bus.ts（#19）
```
### 3.3 Claude のアダプタ（#18）と、偽の基盤（#17）
- **対応**【確: 型】: `system/init` → started ／ assistant の text → text ／ tool_result → tool ／ `canUseTool` → permission_request（道具が `AskUserQuestion` なら question。答えは `updatedInput.answers`【確: sdk-tools の型。通るかは【未: #18】】）／ `rate_limit_event` → quota（`resetsAt` 秒 → ms、`rateLimitType` → window）／ result → result か error。`Usage.modelCalls` は result の `num_turns`
- **前のターンの残りの result**【確: m0 #51】: resume のターンで、こちらの発言の処理より先に、止めた裏の仕事の知らせに対する result（`origin.kind=task-notification`、または成功で `num_turns=0`・assistant の行がまだ無い物）が届く。それはターンの終わりと読まずに次を待つ。assistant・user・result・部分の出力・承認待ちのどれも 5 分来ない・本物の result が来ないまま反復が終わったら `error(kind=runtime)`（「基盤が返事を返さなかった」）
- **起こし方**: `permissionMode:"default"` 固定・`settings:{disableAllHooks:true, disableSkillShellExecution:true, env:<§5.5 の 6 で作る戻しの表>, enabledPlugins:<§5.5 の 6 の (d)。プロジェクトに在る時だけ>}`（`settingsDelivery:"initialize"`）・`systemPrompt:{type:"preset",preset:"claude_code",append:<固定の文。D4 から、最後の返事の末尾に `<san-summary>` の囲い（結論・あなたがやる事・確かめた事。600 字まで）を頼む文を含む>}`・`settingSources` は渡さない（D9）・`strictMcpConfig:true` 固定（外せない）と `mcpServers:<${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json の直下の mcpServers のうち形の正しい物>`（§5.7。ターンごとに読み直す）・`spawnClaudeCodeProcess` で scope に入れる・`forceAsk` の扱いは §5.5
- **発言の頭**（core が付ける）: `[2026-12-15 16:40 +09:00 出どころ=owner 入口=web]` + 改行 + 本文。時刻帯は設定の `timezone`（IANA の名前。既定は null = 機械の時刻帯）。`signin` の日付も同じ時刻帯
- **multiSelect の答え**: API は `answers:{<問いの文>:[label,…]}`（自由入力は 1 要素）。Runtime の `Answer.answers` は `", "` で繋いだ 1 つの文字列【確: sdk-tools の型のコメント】
- **終わり方と `ErrorKind`**（`classify.ts`。純関数。上から順に当てる。`subtype` だけでは決めない）:

| SDK の終わり方 | kind |
|---|---|
| `cancel` の後の終わり（`aborted_streaming`・`aborted_tools`）・`query` が終了コード 143 / SIGTERM で投げた | stopped |
| result が `is_error=true` で、そのターンに (a) `rate_limit_event` の `status=rejected` (b) assistant の `error=rate_limit` (c) `terminal_reason` が `blocking_limit` `five_hour_line_reached` `rapid_refill_breaker` のどれかが在る。`resetsAt` はそのターンの rejected の値（無ければ null） | quota |
| assistant の `error` が `authentication_failed` `oauth_org_not_allowed` `account_on_hold` `verification_required` `billing_error`・起動の失敗の `startup_failure_reason` がサインイン系（`org_signin_ended` など） | auth |
| `query` がほかの形で投げた（SIGKILL・ほかの終了コード）・result 無しで反復が終わった | crashed |
| `error_during_execution`・`error_max_turns`・`error_max_structured_output_retries`・`terminal_reason` が `api_error` `model_error` `prompt_too_long`・assistant の `error` が `overloaded` `server_error` `invalid_request` `model_not_found` `max_output_tokens` | runtime |
| 上のどれでもない `is_error=true`（`budget_exhausted`・`error_max_budget_usd` を含む。`maxBudgetUsd` を渡さないので来ない見込み【推】）。生の形を `raw` に入れる。自動でやり直さない | unknown |

- 上限に当たった時の実際の形は【未】。当たったら `error_raw` を見て、この表に足す
- **偽の基盤の台本**（`src/runtime/fake.ts`）。正規化した後の Event を返す。SDK の生の形（`subtype=success`・`is_error=true` など）は `classify.ts` のテストの入力に置く
```ts
export type FakeStep =
  | { emit: Event }
  | { waitAnswer: string; allow: FakeStep[]; deny: FakeStep[] }   // requestId の答えを待って枝を選ぶ
  | { sleep: number }                                            // 偽の時計で ms 進むまで待つ
  | { hang: true }                                               // cancel されるまで止まる（cancel で error(kind=stopped)）
  | { throw: string };                                           // 反復が投げる（途中で落ちる）
export type FakeScript = { probe?: Probe; fingerprint?: string; turns: FakeStep[][] };  // n 回目の run が turns[n] を使う。足りなければ最後を繰り返す
```

## 4. API（`/api`。JSON。振る舞いの台帳を兼ねる）
### 4.1 待ち受けと段
> TCP の列（ブラウザ・段 1 と 2 のヘッダと Cookie）は、D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10
| | TCP `127.0.0.1:8810` | Unix ソケット（0600） |
|---|---|---|
| 相手 | ブラウザ（`tailscale serve` 越し） | 同じ機械の CLI |
| 段 0 | `GET /api/health` だけ | 同じ |
| 段 1（読む・頼む・止める） | `Tailscale-User-Login` が設定の `owner_login` と一致（無い・違う・設定が空 → 403） | 繋げた時点で満たす |
| 段 2（承認・許可の組・端末） | 段 1 + 端末の Cookie（無い・失効 → 403 `device_required`） | 繋げた時点で満たす（印の在る所からは CLI が断る。§5.5） |
| ほか | `Host` が `public_origin` か `127.0.0.1:8810` 以外 → 403。書き込みは `Origin` 一致と `Content-Type: application/json` を必須 | 静的ファイルは出さない。`via='cli'` で記録 |

**入口（D2a。`docs/design/discord.md` §2・§3.4・§6）**: ソケットは全部の要求で相手を見分け（§5.5 の 5）、入口 `via` を決める。TCP は `web`、ソケットは `cli` / `discord`（`self-agent-next-discord.service`）/ `hand`（`self-agent-next-hand.service`）。順に断る:
1. 口の名前が前方一致だけ・一時の unit・確かめられない（suspect）→ 全部の API で 403 `origin_suspect`
2. 申告のヘッダ `X-San-Via` が在り、決めた `via` と違う → 403 `via_mismatch`
3. `via` が `discord` か `hand` で、旗 `servers.discord_enabled` が 0 → 全部の API で 403 `discord_off`（入れた時は 0。`san discord on` で開ける）
4. §4.2 の段の欄が「口 discord」の API（A26・A27）は `via=discord` だけ（ほかは 403 `discord_only`）
5. `via=hand`: §4.2 の段の欄が「右腕 ○」「右腕 △」「右腕だけ」の API だけ通す（ほかは 403 `hand_forbidden`）。「右腕 △」は本文の `grant`（札。D2b）をハンドラが検べる（§4.4）。「右腕だけ」の API はほかの入口に 403 `hand_only`
6. `via=discord`: 印で断る API（A7・A8・A21〜A24・A28・A31〜A34）は 403 `discord_forbidden`。A18 は 3 項目の照合（§5.5 の 5）と、危険の印の allow は PIN（§4.5）
7. 要求元が分からない（unknown）: suspect の次に見る。A1・A3・A28 の止める側（`enabled:false`）のほかは全部 403 `origin_unknown`（A18 は gate が断り audit に残す）。A3 は秘密でない最小の物（`{peer_check, discord:{enabled}}`）だけ返す。A28 の開ける側（`enabled:true`）は受けない
8. 起動時の自己診断（`peer_check`）が `broken` の間は、旗が on でも `via=discord`・`via=hand` を 403 `peer_broken`。要求元が分からない `discord off` は、既に off なら何もしない（audit も unit の停止も無し）。書く時は audit の detail に `origin:"unknown"`。退き先: 見分けが壊れて CLI も使えない時は `san discord off`（unknown からも通る）か、`systemctl --user stop self-agent-next-discord.service`（口を止める）か、Server を止める
### 4.2 一覧（42 本）
> A2・A21〜A25（端末と仮の Web）は、D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10
段の欄の「右腕 ○」= `via=hand` に通す、「右腕 △」= 札が要る（§4.4）、「右腕だけ」= `via=hand` だけ、どれも無い = `via=hand` に 403。「口 discord」= `via=discord` だけ。
**`via=hand` の読み（D9a。`src/http/hand-view.ts`）**: A4・A6・A9・A11・A12 は右腕には別の形を返す。渡す欄は列挙する（cli の view に欄が足されても右腕には渡らない）。出口（`src/outlet`）を通した物だけで、承認の `input`・要約（命令の全文）・知らせの要約・生の行の `body`・プロジェクトのパスと許可の組・`usage`・Server の名前と id・`caps`・`runtime`・`detail` は載らない。セッションは `{id,title,project:{id,name},status,display,status_at,pending_approvals,retry_due_at?,last_line}`。行は `{seq,turn_id,kind,text,created_at}`（道具は名前と絞った 1 行・system は 1 行目・発言と返事は伏せた本文で 1500 字まで）。秘密を読んだかもしれないターン（許した承認の型に `secret`。kinds の無い古い行は代表の型が `secret`・`self`・`remote_destroy`。digest に secret の読み出しが在る）の発言と返事の本文・要約（digest）の文・最後の行は渡さず決まった文に替え（digest は数だけ。secret の先は数）、道具と system の行は厳しい設定で伏せる。知らせは、そのターンか、そのセッションの直近のターンが秘密のターンなら、本文と題の写しを決まった文に替える。承認は `{id,kind,session_id,turn_id,tool,danger,status,expires_at}`、承認・質問の知らせの本文は「承認待ち（道具）…」の決まった文。要約（digest）は伏せた本文と機械の控え。題・名前は 1 行の出口。A6 は `{id,name,runtime}`
| 番号 | メソッド・パス | 段 | 要求 → 応答 |
|---|---|---|---|
| A1 | GET `/api/health` | 0 | → `{ok}` |
| A2 | GET `/api/me` | 1 | → `{level:1\|2, device?:{id,label}}` |
| A3 | GET `/api/status` | 1 | → `{server:{id,name,version,boot_at}, quotas:[{runtime,account,window,status,resets_at,seen_at}], signin:[{runtime,signed_in,expires_at,checked_at}], counts:{inbox,running,queued,quota_wait}, peer_check, discord:{enabled,owner_set,pin?}, hand:{alive,reports_dropped}}`（最初の画面の上の 1 行。`pin` は `unset` / `set` / `locked` で、ソケットの `via=cli` にだけ出す（TCP・discord・hand・unknown・印（`X-San-Turn`）の付いた要求には出さない。D8・D11））。`peer_check` は要求元の見分け（§5.5 の 5）の起動時の自己診断 `ok` / `broken` / `skipped`（Linux 以外）。signin は `notify/signin` がメモリに持つ最後の `probe` の結果（起動の 30 秒後に 1 回、以後 24 時間ごと。まだ無ければ `[]`）。`discord` は止め手の旗と、設定の `discord.owner_user_id` が在るか（値は出さない） |
| A4 | GET `/api/inbox` | 1 右腕 ○ | → `{waiting:[Notice], info:[Notice]}`。waiting = approval・question・failed・interrupted、info = done・signin_expiry。各組は「`due_at` の在る物を近い順 → 無い物を古い順」（時間切れ済みの承認は `due_at` が NULL なので、生きている承認より前に来ない）。Notice = `{id,kind,session:{id,title,project,runtime,server},approval?,body,due_at,created_at}`。留め具の「ほかに N」は、開いているセッションの分を除いてクライアントが数える。`kind` が done の Notice には `hand_report`（札の送りで始まったターン = 右腕が報告する物か。口はそうでない物だけを `#右腕` に 1 行。D11） |
| A5 | POST `/api/notices/:id/ack` | 1 | → 204（片付ける。pending の承認の行は 409） |
| A6 | GET `/api/projects` | 1 右腕 ○ | → `[Project]` = `{id,name,path,runtime,policy}` |
| A7 | POST `/api/projects` | 2 | `{name,path,policy?}` → Project。422: 絶対パスでない・無い・`~/.claude` の下・Server の置き場の下・`/`・`$HOME` そのもの・`policy` が §5.4 に反する |
| A8 | PATCH `/api/projects/:id` | 2 | `{name?,policy?}` → Project。422: `policy` が §5.4 に反する |
| A9 | GET `/api/sessions?project=&display=` | 1 右腕 ○ | → `[Session]` = `{id,title,project,runtime,server,status,display,detail,status_at,last_line,pending_approvals,retry_due_at?,caps}`。あなたの番が先頭 |
| A10 | POST `/api/sessions` | 1 右腕 △ | `{project_id,title?,model?,effort?,text?}`（`via=hand` は `grant` が必須。題の頭に「右腕: 」を付ける = `[` で始まる題を作れない。D9a。`via=discord` は `/san new` で、`actor_user_id`（= 設定の owner）と `interaction_id` が必須・`text` は 6000 字まで（422）。違えば 403 `discord_mismatch`・同じ interaction は 409 `interaction_used`（台帳 `discord_commands`）。ほかの via が付けると 422。D11）→ `{session,turn?}`。モデルと effort は後から変えられない |
| A11 | GET `/api/sessions/:id` | 1 右腕 ○ | → `{session, approvals:[pending], turn?:{id,status,attempt,retry_due_at,error_kind,usage,digest,origin,via}}`（`digest` は D4。`origin`・`via` は頼んだ人で、Discord の口が開始の行に使う。D6） |
| A12 | GET `/api/sessions/:id/lines?after=&before=&limit=` | 1 右腕 ○ | → `{lines:[{seq,turn_id,kind,body,created_at}], more}`（既定 100・上限 500） |
| A13 | POST `/api/sessions/:id/messages` | 1 右腕 △ | `{text}`（`via=hand` は `grant` が必須。`via=discord` は `/san send` で、A10 と同じ `actor_user_id`・`interaction_id`。D11）→ `{turn}`。409 `turn_active`。quota_wait のときは受けて、待ちを取り消す |
| A14 | POST `/api/sessions/:id/stop` | 1 右腕 ○ | （`via=discord` は `/san stop` で、A10 と同じ `actor_user_id`・`interaction_id`。D11）→ `{session}`。queued・running・waiting_approval・quota_wait に効く。ほかは 409 |
| A15 | POST `/api/sessions/:id/continue` | 1 右腕 △ | `{}`（`via=hand` は `{grant}`）→ `{turn}`。interrupted・failed・stopped 以外は 409 `not_resumable` |
| A16 | POST `/api/sessions/:id/cancel-retry` | 1 | → `{session}`（［やり直さない］。quota_wait 以外は 409） |
| A17 | GET `/api/approvals/:id` | 1 | → Approval = `{id,kind,session_id,turn_id,tool,summary,input,questions?,rule,kinds,danger,status,expires_at,decided_at,via,input_sha256}`。`kinds` は当たった型の全部（質問と古い行は null）・`turn_id` は承認のターン（どちらも D7。口の厳しさの見分けとカードの理由）。`input_sha256` は台帳の `approvals.input`（JSON の文字列のまま。正規化しない）の UTF-8 の SHA-256 の 16 進。口はこれをカードに持たせて A18 に返すだけ（口が自分で作らない） |
| A18 | POST `/api/approvals/:id/decision` | 2 | `{behavior:"allow"\|"deny", confirm?:true, answers?, message?}` → Approval。409 `already_decided`（時間切れ・取り消しの後を含む）・409 `confirm_required`（`danger` で allow なのに `confirm` が無い。`via=discord` も同じ）。`via=discord` は `actor_user_id`・`message_id`・`input_sha256` が必須（無ければ 422。ほかの入口は付けられない）で、§5.5 の 5 の照合。`via=discord` の危険の印の allow は、照合と `confirm` の後に `pin` を照合する（§4.5。D8）。`pin` は `via=discord` で危険の印の付いた承認を許す時だけ（ほかに付ければ 422。ほかの入口は付けられない）。`via=cli` の `san approve --danger` は今までどおり PIN 不要 |
| A19 | GET `/api/events` | 1 | SSE（§4.3） |
| A20 | GET `/api/cache-check` | 1 | → `{total,changed,sessions:[{id,title}]}`（G3。今の版で `prompt_hash` が変わるセッション） |
| A21 | POST `/api/devices/pair` | 1 | `{code,label}` → 204 + `Set-Cookie`。違う・切れた・使用済み → 403 |
| A22 | GET `/api/devices` | 2 | → `[{id,label,created_at,last_seen_at,current}]` |
| A23 | DELETE `/api/devices/:id` | 2 | → 204 |
| A24 | POST `/api/devices/pair-code` | ソケットだけ | → `{code,url,expires_at}`（§7） |
| A25 | GET `/`・`/assets/*` | 1 | 仮の Web の静的ファイル（TCP だけ。`Content-Security-Policy: default-src 'self'`） |
| A26 | POST `/api/approvals/:id/card` | ソケットだけ・口 discord | `{message_id, content_sha256}` → 204（カードの登録。口がカードを出した直後に。message_id は数字 20 桁まで、content_sha256 は 16 進の小文字 64 字。先勝ち・1 承認に 1 つ → 409 `card_exists`。決まった後 → 409 `already_decided`）。audit `approval.card`（値は残さない） |
| A27 | GET `/api/discord/config` | ソケットだけ・口 discord | → `{owner_user_id, guild_id}`（口が起動時に読む。設定ファイルが正で、API からは書けない） |
| A28 | POST `/api/discord` | ソケットだけ | `{enabled}` → `{enabled, stopped, failed}`（止め手。`san discord off\|on`。印で断る API。off で口の unit を止める: 在る時だけ `systemctl --user stop`。無効にする・`--stop-turns` は D3・D9a）。audit `discord.off` / `discord.on` |

| A29 | POST `/api/grants` | ソケットだけ・口 discord | `{actor_user_id, message_id, text, project_id?}` → `{grant, expires_at, uses_left, follow_left}`（札を出す。口が、オーナーの発言を右腕に渡す時に。§4.4）。`actor_user_id` が設定の `discord.owner_user_id` と違う → 403 `discord_mismatch`、未設定 → 403 `discord_owner_unset`。同じ `message_id` の 2 枚目 → 409 `grant_exists`。`text` は 4000 字まで。`project_id` はプロジェクトの channel の発言の時だけ（無ければ `#右腕` = 登録済みの全部）。audit `grant.issue` / `grant.refuse_issue` |
| A30 | POST `/api/grants/end` | ソケットだけ・右腕だけ | `{grant}` → 204（右腕の unit の送り手が、そのターンの `result` を受けた時に札を失効させる。知らない札 → 404。既に失効なら何もしない）。audit `grant.end` |
| A35 | POST `/api/hand/messages` | ソケットだけ・口 discord | `{message_id, channel_id, text, grant, project_id?, session_id?}` → 202 `{queued}`（D9a。口がオーナーの発言を札と一緒に右腕へ積む。Server が頭に `[場所=右腕]` / `[場所=project:<名前>]` / `[場所=project:<名前> session:<id>]` を付ける）。右腕が受け取りに来ていない（最後に来てから 60 秒）→ 503 `hand_down`、列が 10 → 429 `hand_busy`、同じ発言 → 409 `message_exists`。札は Server が引き、オーナーの札で生きていて、`message_id`・`text`・場所（`project_id`）が札を出した時と同じ時だけ積む（違えば 403 `grant_mismatch`・知らない札は 403 `grant_unknown`）。右腕に渡す本文は札の原文。断った時は札をその場で失効させる。列は Server のメモリだけ |
| A36 | GET `/api/hand/messages?wait=` | ソケットだけ・右腕だけ | → `{messages:[{id,kind,message_id,text,grant,at}]}`（D9b: `kind` は `owner`（口が積んだ発言）か `event`（Server が積んだ報告。`message_id` は Server の id、`grant` は続きの札か null））（右腕が受け取る。在れば全部すぐ・無ければ `wait` ms（上限と既定 25 秒）待つ。来ている間と来てから 60 秒は「生きている」） |
| A37 | POST `/api/hand/replies` | ソケットだけ・右腕だけ | `{reply_to, text}` か `{reply_to, unavailable:"down"\|"quota"\|"limit"\|"busy"}` → 204（右腕の返事。1 つの発言に 1 つ。知らない・返した発言 → 404 `unknown_message`。6000 字を超えた分は切る） |
| A39 | POST `/api/hand/notes` | ソケットだけ・右腕だけ | `{note:"resume_failed"}` → 204（D9b。右腕の 1 行の知らせ。文は Server の決まった物で、A38 に `to:"hand"` で出る。1 時間に 3 回まで（超えたら黙って捨てる）。知らない鍵は 422。audit `hand.note`） |
| A40 | GET `/api/sessions/:id/full?turn=` | 2 口 discord | （D11。`/san full`）→ `{turn_id,status,text,chars}`。終わったターン（done・failed・interrupted・stopped）の返事（assistant の行）の全文。`turn` を省くと最後のターン。秘密を読んだかもしれないターン（承認の型か digest の secret）は `{turn_id,status,withheld:"secret"}` で本文を返さない。終わっていないターンは 409 `turn_active`・無いターンは 404。口が出口の関数を通して押した人にだけ出す |
| A41 | GET `/api/reports/daily?date=` | 1 | （D11。毎朝の記録）→ `{report:{date,from_at,to_at,created_at,posted_at,stored,counts,lines}\|null}`。`date` を省くと最後の記録（時刻を過ぎていて作っていなければ作る）。`date`（YYYY-MM-DD）を付けると作った物か、無ければその場で数えた物（`stored:false`。台帳に残さない）。まだ時刻の来ない日・形の違う日は 422 |
| A42 | POST `/api/reports/daily/:date/posted` | 1 口 discord | （D11）→ 204。口が `#右腕` に出す前に付ける印（1 日に 1 回。出した後の 2 回目は 409 `already_posted`・無い日は 404） |
| A38 | GET `/api/hand/replies?wait=` | ソケットだけ・口 discord | → `{replies:[{reply_to, channel_id?, text?, unavailable?, to?, session_id?, head?, mention?}], hand_alive}`（D9b: 報告の返事と右腕の知らせは `to:"hand"`（`#右腕` に出す。`head` = 「プロジェクト · 題」、`mention` = Server が決めた鳴らすか）。報告の「今答えられない」は返さず数える）（口が受け取り、出口を通して発言の在った channel に出す。口が落ちている間は 50 件まで溜める。右腕が来なくなって 60 秒を過ぎたら、返事の無い発言に `unavailable:"down"` を返して札を失効させる） |
| A31 | GET `/api/pin` | ソケットだけ | → `{state:"unset"\|"set"\|"locked", fails, fails_max:5, card_fails_max:3, set_at, locked_at}`（`san pin status`。値は出さない。印で断る API） |
| A32 | POST `/api/pin` | ソケットだけ | `{pin}` → A31 の形（`san pin set`。決め直すと違えた数は 0・閉じていれば開ける。形が違えば 422 `invalid_pin`（値は文に入れない）。印で断る API）。audit `pin.set`（値は残さない） |
| A33 | DELETE `/api/pin` | ソケットだけ | → A31 の形（`san pin clear`。未設定に戻す = Discord から危険の印は許せない。印で断る API）。audit `pin.clear` |
| A34 | POST `/api/pin/unlock` | ソケットだけ | `{}` → A31 の形（`san pin unlock`。違えた数を 0 に・閉じていれば開ける。印で断る API）。audit `pin.unlock`（前の数と閉じていたか） |
- 誤りは `{error:{code,message}}`。**全応答のヘッダ `X-Server-Now`** と SSE の `hello` に Server の今（ms）を入れる（残り時間を実時間で減らす元。本文には入れない）
### 4.3 SSE（`GET /api/events`。全セッション分を 1 本で）
- イベント: `hello` `{server_id,boot_id,line_seq,server_now}`（繋いだ直後に 1 回）／`line`（lines の 1 行。**`id:` = seq**。ほかのイベントに `id:` は付けない）／`session`（Session）／`approval`（Approval）／`notice` `{id,kind,session_id,handled}`／`quota`（quotas の 1 行）／`reset` `{}`。#23 は `BusEvent` の id で台帳を読んでから流す
- 25 秒ごとに `: ping`。**繋ぎ直し**: `Last-Event-ID`（= 最後に受けた行の seq）より後の行を、古い順に 1000 行まで出し直す。超えたら `reset`
- 状態（session・approval・notice・quota）は出し直さない。クライアントは `hello` のたびに A3・A4・A9 を取り直す。**取り直しの間に届いたイベントは溜め、取り直しの応答を当てた後に、届いた順に当てる**（SSE が後勝ち。取り直しの応答で新しい状態を上書きしない）。`line` は手元の最大の seq 以下なら捨てる。決め: 状態は台帳から引き直せば足り、連番の表を M1 に足さない（M3 で足す）
- `boot_id` は `main.ts` が起動ごとに `lib/id.ts` で作り、core に引数で渡す（`turns.owner_boot` と同じ値）

### 4.4 右腕の札（D2b。`docs/design/discord.md` §2.1）
- 札の `grant` は乱数 128 bit の 16 進 32 字。台帳（`grants`。移行 `004-grants.sql`）は SHA-256 だけを持ち、audit は頭 8 字だけ（`grant:<8 字>`）。発言の id・発言の主の id も audit には SHA-256 の頭 8 字
- オーナーの札: 使える回数 5・期限 10 分・A30 か Server の起動で失効。`project_id` が在ればそのプロジェクトだけ。続きの送りの残り 3 を持つ
- 続きの札（`kind=follow`）: `core/grants.ts` の `issueFollow(ctx, 報告したターンの id)`（API は無い。報告の配り `http/hand-reports.ts` が Server の中から呼ぶ。D9b）が、そのターンを始めた札の送り（`grant_uses.turn_id`。移行 `006-reports.sql`。やり直しのターンは `retry_of` をたどる）から起点の札を引き、札の送りで始まったターンの報告からだけ出す（札の送りの後に CLI で直に送ったターンには出さない）。出さない時は訳 `not_grant`・`used_up`・`too_old` を返す。報告したセッションのプロジェクトのセッションに送る・続けるだけ（起こすは断る）。1 回ごとに起点の残り 3 を減らす。期限は出してから 10 分（`FOLLOW_TTL_MS`）で、起点の発言から 24 時間（`FOLLOW_MAX_AGE_MS`）を過ぎたら出さない・使わせない（オーナーの決定。discord.md §2.1）
- 送りの本文: 頭の 1 行（§3.3。右腕の送りは `出どころ=右腕 入口=hand`）の後に、送りごとに Server が作る乱数の印（16 進 8 字。原文にも右腕の文にも無い物）を名乗る行、`[原文 <印>]`、原文を行ごとに `> ` で引いた物、`[/原文 <印>]`、`[右腕の指示]`、右腕の文を行ごとに `| ` で引いた物。どちらも改行とタブのほかの制御文字（単独の `\r`・C0・C1・U+2028・U+2029）を空白に直してから行に分ける（右腕の文から囲いも印の行も作れない）。A15（続ける）は本文が無いので添えない。`via=hand` 以外の送りは今のまま（`grant` は 422）
- 検査は入口の検査（§4.1。suspect・申告・`discord_off`・`peer_broken`・unknown）の後。送りが失敗した時（404・409 など）は回数を減らさない
- 403 の理由: `grant_required`（無い）・`grant_unknown`（知らない）・`grant_expired`（期限）・`grant_ended`（A30・Server の起動の後）・`grant_used_up`（6 回目）・`grant_scope`（プロジェクトの札で別のプロジェクトへ）・`follow_used_up`（続きの 4 回目）・`follow_scope`（続きで別のプロジェクトへ・起こす）。どれも audit `grant.refuse`（`{code, action}`）。使った時は `grant.use`、起動の失効は `grant.end_all`

### 4.4.1 右腕の報告と上限（D9b。`docs/design/discord.md` §2・§2.1 の D9b の実装の行）
- 報告: `http/hand-reports.ts` が Bus の `turn.ended`（done・failed・interrupted）を聞き、札の送りで始まったターン（`followOrigin` が引ける）の物だけ（承認・質問の待ちは配らない）、A36 の列に `kind:"event"` で積む。右腕が生きていない・列が一杯・上限の時は捨てて数える（A3 の `hand.reports_dropped`・audit `hand.report_drop`）。配ったら audit `hand.report`（`{kind,turn,follow}`）
- A37 の報告の返事は `#右腕` 宛て。鳴らすのは誤り・中断と、続きの札が使われなかった終わりの報告
- A14 の `via=hand` は本文に `turn`（そのターンの元の発言の id。道具の層が付ける）が要る。報告で起きたターンは報告したセッションだけ（違えば 403 `stop_scope`）。知らない・返した後の発言は 403 `hand_turn_unknown`
- 上限（`core/hand-limits.ts`。台帳 `hand_uses`。`006-reports.sql`）: `via=hand` の A10 は 1 日 20 件・A13 と A15 は合わせて 1 時間 20 回・報告は 1 時間 12 回。超えたら 403 `hand_limit`（A10・A13・A15）と、知らせ（notices の kind `hand`。直近の窓の中に同じ種類の物が在れば出さない = 窓の長さに 1 回）・audit `hand.limit`

### 4.5 PIN（D8。`docs/design/discord.md` §3.3・§6）
- 置き場: 台帳の `servers.pin_hash`（scrypt。N=2^15・r=8・p=1・32 バイト。塩 16 バイト。作り方は `pin_params`）。平文は持たない。台帳は 0600 で、判定では `self` と `secret`（データの置き場）に当たる
- 形: 6 桁以上の数字か、数字だけでない 8 字以上。64 字まで・制御文字と前後の空白は不可
- A18 の `via=discord`・危険の印の allow の順: 3 項目の照合（403 `discord_mismatch`。数えない）→ `confirm`（409）→ PIN。PIN の 403: `pin_unset`（未設定）・`pin_locked`（閉じている。正しくても）・`pin_card_closed`（その承認で 3 回違えた）・`pin_required`（無い。数えない）・`pin_wrong`（違い。文に残りの回数）・`pin_wrong_locked`（違いで続けて 5 回目 = いま閉じた）。比べ方は `timingSafeEqual`。成功で続けて違えた数は 0
- 数: 続けて違えた数（`servers.pin_fails`）と承認ごとの数（`approvals.pin_fails`）は台帳に持ち、再起動で戻らない。5 回で閉じる（`pin_locked_at`）。開けるのは A34（`san pin unlock`）か A32（`san pin set`）
- 知らせ（notices の kind `pin`。Server が照合の中で作る。口を通さず A18 を叩かれても出る）: 違えるたび「PIN を違えた（残り N 回で閉じる・このカードは残り M 回）」・閉じた時「PIN を 5 回違えたので、Discord からの危険の許しを閉じた。CLI で開ける（san pin unlock）」・前回の成功から違いが在った後に許した時「PIN で危険の印を許した（前回の成功から N 回違えた）」。承認に結び付けない（決まっても片付かない。`san ack` で片付ける）。PIN も違えた値も入れない
- audit: `approval.refuse_pin`（`{reason, fails?, card_fails?}`。`pin_locked`・`pin_unset` は同じ承認・同じ理由で 1 分に 1 行まで）・`pin.ok`・`pin.lock`・`pin.set`・`pin.clear`・`pin.unlock`。PIN の値はどこにも書かない
- 限界: 口の unit に入った者（同じ uid）は、オーナーが 1 回打てば平文の PIN を見られる（PIN が守るのは Discord のアカウントだけを取られた時）。台帳を読めた者は 6 桁の数字なら手元で約 1 日で総当たりできる（同じ uid は守りの外）。modal の欄は伏せ字にならない

## 5. 承認
### 5.1 判定の順（`src/approvals/rules.ts`。先に当たった物で決まる）
(1) **必ず訊く型**（コードの定数）→ 訊く。`danger` の印もここで付く → (2) 許可の組（プロジェクトの `policy`）→ 通す → (3) **通す型**（コードの定数）→ 通す → (4) どれにも当たらない → 訊く。柵ではなく鳴子（arch §8.2）だが、文字列の一致ではなく下の手順で読む。
### 5.2 Bash の読み方（命令を文字列の一致で見ない）
1. **切る**: クォートを追いながら `;` `&&` `||` `|` `|&` `&` 改行で区切る。`$(…)`・バッククォート・`<(…)`・`>(…)` の中身は、別の区切りとして足す。語のクォートと `\` を外してから命令の名前と副コマンドを読む（`\git push`・`git 'push'` も vcs に当たる）
2. **包みを剥がす**（剥がすのは **必ず訊く型を探すときだけ**。先頭に `VAR=値` か `env` が付いた区切りは、通す側に当てない = 訊く。例: `GIT_EXTERNAL_DIFF='sh ./x.sh' git diff`・`LD_PRELOAD=… ls`・`PATH=.:$PATH ls`。`VAR=値` だけの区切りは後ろの区切りに効くので、その命令の全体を通す側に当てない）: 先頭の `VAR=値`、`env`・`sudo`・`nohup`・`time`・`timeout`・`nice`・`command`・`exec`・`xargs`（とそのオプション・値）は剥がし、残りを命令として読む（`sudo` は剥がした上で priv にも当たる）。`bash` / `sh` / `zsh` の `-c '<文字列>'` と `eval '<文字列>'` は、文字列を 1 から読み直す
3. **命令と副コマンド**: 命令の名前は basename（`/usr/bin/git` → `git`）。`git` `gh` `npm` `pnpm` `yarn` `docker` `systemctl` `loginctl` `tailscale` は **大域オプションを飛ばして** 副コマンドを見る。`-` で始まる語を飛ばし、値を取る物（git の `-C` `-c` `--git-dir` `--work-tree` `--namespace`／gh の `-R` `--repo`／npm の `--prefix` `-w` `--workspace`／docker の `-H` `--context` `--config`／systemctl の `-M` `-H`）は次の語も飛ばす。例: `git -C x push`・`git -c a=b commit`・`gh -R o/r pr merge` は vcs に当たる
4. **読めない形は `opaque`（必ず訊く）**: クォートが閉じない・命令の位置が変数や展開（`$X` `${…}`・`$(…)`・バッククォート）かグロブ（`/usr/bin/s?h`・`/bin/r?`。包みの後ろも。#50）・`-c` / `eval` / `xargs` の中身が直書きの文字列でない・シェルに流し込む形（`| sh`・`| bash`・`bash <<EOF`・`sh < file`・`source` / `.`）・関数や alias の定義・剥がしが 5 段を超える
5. **決める**: 区切りの 1 つでも必ず訊く型 → 訊く（危険が 1 つでも在れば `danger`）。**全部の区切り**が許可の組か通す型 → 通す。ほかは訊く。`/dev/null`・`&1`・`&2` 以外へのリダイレクトが在る区切りは通さない
### 5.3 最初の表
- 型は重なって当たる。判定は当たった型の全部（`Verdict.kinds`）を返し、代表の型 `rule`（表示と `approvals.rule`）は `remote_destroy` → `self` → `secret` → `vcs` → `deploy` → `priv` → `listen` → `outside` → `guard` → `exec` → `destroy` → `opaque` の順で先の物（D5a）
| 型 | 当たる物 | 危険（2 段階） |
|---|---|---|
| 必ず訊く `remote_destroy`（D5a。`discord.md` §3.2） | 外のサービスの取り返しのつかない操作。**MCP の道具**: `mcp__<server>__<tool>` の tool の部分（NFKC で直す）を英数字でない字と大文字の境で語に切り、さらに大小の境で切らない語も足して（`dELETE`・`DELETEs`）、語が `delete` `remove` `destroy` `drop` `purge` `terminate` `revoke` `wipe` `erase` `uninstall` `truncate` と一致するか、それで始まるか終わる（`deleteall`・`batchdelete`・`softdelete`・`dropdb`。`un` で始まる語 `undelete` は除く。`dropbox` のような当たり過ぎは許す）。入力: 最上位の文字列の値がこの 11 語のどれかと一致（大小無視。`{action:"delete"}`。2 段目は鍵が `action` `operation` `op` `method` `command` の時だけ）・値が配列の命令（`{args:["aws","s3","rb",…]}`・`{command:"aws",args:[…]}`）は繋いで Bash として読む・鍵 `method` `http_method` などの値が `DELETE`・鍵 `command` `cmd` `cli_command` などの値か、表の命令の名前で始まる値は Bash として読む。`tools_allow` に入れた道具でも入力で当たれば訊く。**CLI**（包み・絶対パス・`-c` の中は今の読み方。`npx` `bunx` `uvx` `pnpm exec|dlx|<bin>` `yarn dlx|<bin>` `npm exec|x` `bun x` `pipx run` の中の命令も表に当てる）: `gh` の `<組> delete`・`release delete-asset`・`repo deploy-key|autolink delete`・`project *-delete`・`secret|variable remove`・`pr close --delete-branch|-d`・`api` の `-X` / `--method` が `DELETE`・`api graphql` の本文の mutation の最初の field が `delete` `remove` `archive` で始まる／`curl` の `-X`（束の中も）・`--request` が `DELETE`、または GET・HEAD でない送り（`-X POST`・`-d`・`--json`・`-F` など）で URL の道の語に 11 語のどれか／`wget --method DELETE`・`http` `https` `xh` `xhs` の位置引数のどこかに `DELETE`／`aws` の操作が `delete-*` `terminate-*` `remove-*` `deregister-*` `purge-*` `batch-delete-*` `schedule-key-deletion`・`s3 rm` `s3 rb`・`s3 sync --delete`／`gcloud` の位置引数に `delete` `destroy`・`storage … rm`／`az` の位置引数に `delete` `delete-*` `purge`／`kubectl delete`／`helm` の `uninstall` `delete` `del` `un`／`terraform` `tofu` `terragrunt`（`run-all` の後ろも）の `destroy`・`apply -destroy`・`state rm`・`workspace delete`／`pulumi` の `destroy` `down`・`cdk destroy`／`docker` の `volume rm|remove|prune`・`system prune`・`image prune -a`・`compose down -v`・`docker-compose down -v`／`npm` `pnpm` `yarn` の `unpublish`／`fly` `flyctl` `vercel` `heroku` `supabase` `netlify` `wrangler` の位置引数（`:` で区切った一節も）に `destroy` `remove` `delete` `rm`。`aws` `kubectl` `helm` `pulumi` `cdk` は大域オプションの値を飛ばして副コマンドを見る。値を取るかを知らないオプションが前に在れば、位置引数のどこかに在れば当てる。表に無い CLI・語の無い道具は今のまま | `gh repo delete`（`deploy` の印のまま） |
| 必ず訊く `vcs` | `git commit`・`git push`・`gh pr merge`・`gh pr create`・`gh api` のうち `-X` / `--method` が GET 以外か `-f` `-F` `--field` `--raw-field` `--input` 付き | `git push` に `--force` `-f` `--force-with-lease` `--delete` `--mirror` `+<ref>` |
| 必ず訊く `deploy` | `gh workflow run`・`gh release create`・`npm` / `pnpm` / `yarn` の `publish`・`docker push`・任意の命令の副コマンド `deploy`・`tailscale` の `serve` `funnel` `up` `down` `set`・名前に `deploy` `merge` `push` `publish` `delete` `destroy` `rollback` `restart` `stop` を含む `mcp__*` の道具（部分一致のまま。語に `delete` `destroy` が在る物は表の順で `remote_destroy` が先に出る） | `gh repo delete` |
| 必ず訊く `priv` | `sudo`・`pkill`・`killall`・`pgrep -f`・`systemctl` / `loginctl` の `stop` `restart` `disable` `kill` `mask` `edit` | `sudo` |
| 必ず訊く `listen` | `0.0.0.0`・`[::]`・値が `127.0.0.1` `localhost` でない `--host` | — |
| 必ず訊く `outside` | Edit・Write・NotebookEdit の先（realpath）が cwd と `/tmp` の外。Bash の書き込み系（`rm` `mv` `cp` `tee` `ln` `chmod` `chown` `mkdir` `touch` `dd` `truncate` `install`・`>` `>>`・git の `--output`）で、語の先が cwd と `/tmp` の外（出力の付け替えの `/dev/null` `/dev/stdout` `/dev/stderr` `/dev/fd/<数>` は除く。`/dev/tty` と、`<` で読む `/dev/fd/<数>` は今のまま） | — |
| 必ず訊く `guard` | cwd の中でも、`.git/`・`.claude/`・`.husky/`・`.githooks/` の下と `.mcp.json` への Edit・Write・NotebookEdit と Bash の書き込み系（フックと設定は、次の命令で任意実行になる）。**後で自動で実行・適用される物を差し替える設定**（#85）: `git config`（`--global` `--local` `--file` `set` `--add` `--unset` も）と `git -c`・`--config-env` の鍵 `core.hooksPath` `core.sshCommand` `core.fsmonitor` `core.editor` `core.pager` `core.askPass` `core.gitProxy` `core.attributesFile`・`credential[.<url>].helper`・`filter.*.clean` `smudge` `process`・`diff.*.textconv` `command`・`diff.external`・`pager.*`・`merge.*.driver`・`sequence.editor`・`gpg[.*].program`・`init.templateDir`・`url.*.insteadOf` `pushInsteadOf`・`remote.*.url` `pushurl` `uploadpack` `receivepack`・`submodule.*.update`・`protocol[.*].allow`・`include.path` `includeIf.*.path`・値が `!` で始まる `alias.*`（鍵だけ・`--get`・`-l`・`list` の読むだけは当てない。`--show-origin` などは読みの印にしない）、`npm pkg set` `delete` の `scripts…`、`npm`・`pnpm`・`yarn` の `config set` `delete` `edit`・`set`（略 `c` `con`〜`config` `pk` も。`--location` `-L` `--registry` `--userconfig` `--globalconfig` `--prefix` の値は飛ばす。`.npmrc` を書く。`_authToken` `_auth` `_password` の鍵は `secret` も）、前置きか `export` の `GIT_CONFIG` `GIT_CONFIG_*` `GIT_SSH` `GIT_SSH_COMMAND` `GIT_EXTERNAL_DIFF` `GIT_EXEC_PATH` `GIT_ASKPASS` `SSH_ASKPASS` `GIT_EDITOR` `GIT_SEQUENCE_EDITOR` `GIT_PAGER` `GIT_PROXY_COMMAND` `GIT_TEMPLATE_DIR` `npm_config_*` `YARN_*` `BUN_CONFIG_*`（大小を問わない。名前は語の境まで）、名前が `.gitconfig` `.npmrc` `.yarnrc` `.yarnrc.yml` `bunfig.toml` `.bunfig.toml` `.gitmodules` `.gitattributes` のファイルと `~/.config/git/config` への書き込み（場所を問わない） | — |
| 必ず訊く `secret` | Read・Grep・Glob の先と Bash の語の先（realpath）が、`~/.ssh`・`~/.gnupg`・`~/.aws`・`~/.netrc`・`~/.npmrc`・`~/.git-credentials`・`~/.docker/config.json`・`~/.kube/`・`~/.config/gh`・`~/.codex`・`~/.claude/.credentials*`・`~/.claude.json`（`~/.claude.json.*` の控えと `~/.claude/backups` も。#43）・Claude の会話の記録と履歴（`~/.claude/projects` `~/.claude/history.jsonl` `~/.claude/todos` `~/.claude/shell-snapshots` `~/.claude/file-history` `~/.claude/paste-cache` `~/.claude/sessions` `~/.claude/session-env`。auto-memory の `~/.claude/projects/*/memory/` の下は実体で見て外す。#85）・`~/.bash_history` `~/.zsh_history` `~/.python_history` `~/.node_repl_history` `~/.psql_history`・`/proc` の下の全部（グロブは当たりうる最も広い範囲で見る。読むだけの命令の引数のグロブは実際の名前で見る: `bash-read` の行）・Server のデータと設定の置き場の下、または名前が `.env` `.env.*` `.envrc` `*.pem` `*.key` `id_*` `.credentials` `.credentials.json` `.credentials.json.*` のファイル（場所を問わない。`.claude/.credentials.json` も。#50）。途中の階層がグロブで最後の名前がこれら（`cat */.env`）、最後の階層がグロブでその親が上の置き場か、直下に `.credentials*` が在る `.claude`（`cat .claude/*`）も当たる。再帰で読む物（`grep -r`・`rg`・`find`・`du -a`・`ls -R`・`tree`・Grep・Glob・途中の階層のグロブ）は、先が上の置き場の祖先（`~`・`~/.config`・`/` など）か、直下に `.credentials*` が在る（見られないときも）`.claude` のフォルダでも当たる。限界: cwd を再帰で読む `grep -r x .`・`rg x` は cwd の `.env`・`.credentials.json` を読める（柵ではなく鳴子） | — |
| 必ず訊く `exec` | 読むだけに見えて任意実行になる口: `git -c …`・`git --exec-path=…`・`find` の `-exec` `-execdir` `-ok` `-okdir` `-fprint` `-fprintf` `-fls`・`rg --pre` | — |
| 必ず訊く `self` | 語の先（realpath）が Server のデータ・設定・ソケットの置き場の下（コードの置き場は含めない。自分自身の開発は普通の作業）・`san` の `approve` `deny` `answer` `project` `device`・`claude` 自身の MCP・設定・プラグイン・本体・サインインを変える副コマンド（§5.7。#43）・自分の待ち受け（`127.0.0.1:<port>`・`localhost:<port>`・ソケットのパス）を含む命令（`curl` など）。**Discord のホスト**（`discord.com` `discordapp.com` `discord.gg` と下位。大小・末尾の点・ポート・`%xx`・全角・`。` を問わない。D5a）: 通信する命令（`curl` `wget` `http` `https` `xh` `xhs` `nc` `ncat` `netcat` `socat` `ssh` `scp` `sftp` `websocat` `wscat` `telnet` `openssl` `aria2c` `lftp` `ftp`・`gh api`）と解釈系（`node` `python*` `perl` `ruby` `php` `deno` `bun` `lua` など）とシェル・`eval` の語と本文（`-c`・`-e`・ヒアドキュメント・`<<<`）、それらへ `|` で流す前の区切りの語、WebFetch の URL のホスト（読めない URL は文字列で見る）、MCP の入力の文字列の値の全部（入れ子も）。（PR #74 の再確認で反転）外す命令（`grep` `egrep` `fgrep` `rg` `ls` `cat` `echo` `printf` `head` `tail` `wc`・`git` の `log` `grep` `show` `diff`）と `git` `gh` の本文の引数（`-m` `--message` `--body` `-b` `--title` `-t` `--notes` `-n`）を除く、全部の命令の語に当てる（`./send.sh`・`rsync`・`git clone`・`npm view` も）。1 つの命令の列に通信する命令と Discord のホストの両方が在れば当てる（`echo … > u; curl $(cat u)`）。解釈系・シェル・`eval` の語と本文（`-c`・`-e`・ヒアドキュメント）と opaque の粗い読みで、`cgroup.procs`・`cgroup.threads`・`/sys/fs/cgroup`・`/proc/<数字|self|thread-self>/`・`org.freedesktop.systemd1`・`busctl` `systemctl` `systemd-run` `dbus-send` `gdbus`・Server の置き場とソケット・`self-agent-next` を含む unit 名（`.service` など）が在れば当てる（当たり過ぎてよい。#76 のレビュー）。**作業セッションの scope（`san-*.scope`）の外へ出られる形**（§5.5 の 5 の見分けを外せる。#50）: `systemd-run`・`dbus-send`・`qdbus`・`dbus-launch`・`dbus-run-session`・`machinectl`・`run0`・`pkexec`・`at`・`batch`・`crontab`（`-l` だけは今のまま `opaque`）・`nsenter`・`unshare`・`cgexec`・`cgcreate`・`cgclassify`・`ssh`（宛先を問わない）・`socat`・`ncat`・`lxc`・`incus` の全部、`systemctl`・`loginctl`・`busctl`・`gdbus`・`tmux` は読むだけの副コマンドの表（`systemctl` の `status` `show` `cat` `list-*` `is-*` `show-environment` `get-default`・`loginctl` の `list-*` `show-*` `*-status`・`busctl` の `list` `status` `tree` `introspect` `get-property` `monitor` `capture` `wait`・`gdbus` の `introspect` `monitor` `wait`・`tmux` の `ls` `list-*` `has-session` `capture-pane` `display-message -p` `show-*`）に無い副コマンド（無い副コマンドは、`systemctl`・`loginctl`・`busctl` は読むだけ、`tmux` は `new-session`）。副コマンドの前に、値を取るかを知らないオプション（`=` の無い `--kill-whom`・`--destination` など）が在れば当たる（副コマンドを読み違えうる）。`tmux` は表に在っても、大域の `-c`・`#(…)` の書式・`;` で続けた命令・`display-message -I` で当たる。`screen` は `-X`・`-Q`（在るセッションへ命令を送る）。語の中に Server のソケットの置き場か `/run/user/<uid>/bus`・`/run/user/<uid>/systemd/` を含む命令（`socat - UNIX-CONNECT:<パス>` の形も）。書き込みの先（Write・Edit・NotebookEdit と Bash の書き込み系・出力の付け替え）が `/sys/fs/cgroup/` か `/proc/` の下、または名前が `cgroup.procs`（cwd の中でも）。解釈系の 1 行（`python3 -c`・`node -e`）の中身は読まない（既定で訊く）。cwd の外への書き込みは表の順で `outside` が先に出る | — |
| 必ず訊く `destroy` | `rm` の再帰（`-r` `-R` `--recursive`。`-rf` などの束ねた形も）・`git reset --hard`・`git clean -f`・`find … -delete`・SQL の `DROP` `TRUNCATE` | 全部 |
| 必ず訊く `opaque` | §5.2 の 4。読めない時は、生の文字列を粗く見て `remote_destroy`（表の命令の名前の後ろ 200 字に削除の語）・`self`（Discord のホスト・systemd と D-Bus の類・`san approve` の類・Server の置き場・自分の待ち受け）・`secret`（秘密の名前と置き場）と危険の印（`rm -r`・強制 push・`reset --hard`・`git clean -f`・`sudo`・`gh repo delete`・SQL の `DROP`）も足す（当たり過ぎてよい） | — |
| 通す `read` | Read・Glob・Grep・LSP・TodoWrite・Task*・ToolSearch・WebSearch・Agent・EnterPlanMode・ExitPlanMode | — |
| 通す `edit` | Edit・Write・NotebookEdit の先が cwd の中（`policy.edit_in_cwd` が false なら訊く） | — |
| 通す `bash-read` | `ls` `cat` `head` `tail` `wc` `grep` `rg` `pwd` `which` `stat` `du` `df` `date`・`git` の `status` `diff` `log` `show` `rev-parse` `ls-files`・`gh pr` の `view` `list` `diff` `checks`・`gh issue` の `view` `list`。`find` は入れない（抜け道が多い）。git の `--output` 付きは通さない（書き込みとして訊く）。**引数のグロブ**（#50 の決定）: 通す引数の表を持つ命令（`ls` `cat` `head` `tail` `wc` `grep` `rg` など）の後ろの読む位置（表の rest。`uniq` `diff` のような決まった位置は展開すると後ろがずれるので除く）の語のグロブ（`*` `?` `[…]`。`**` は `*` と同じ）は、判定の時に cwd（`cd` の後は移った先も）で実際の名前に展開し、名前の全部を 1 語として判定する（秘密・symlink の先・親だけ解いた道）。全部が cwd の中なら名前ごとの判定で決め、cwd の外の名前が在れば今の扱い（当たりうる最も広い範囲）でも見て通さない。展開は bash の既定（頭の `.` は型の頭が `.` の時だけ・`/` をまたがない・`.` `..` は当てない・当たり 0 なら語のまま）で、`[…]` は広く見て語のままの名前も足す。型が指す階層だけを readdir する。今の扱いのまま: 前の区切りで `shopt`・`set`・`GLOBIGNORE=` などを変えた列・固定の頭が cwd の外か `~`・`-` で始まる名前（オプションになる）・名前が 512 を超える・readdir で見る項目が 4096 を超える・型が 1024 字を超える・読めない階層・途中の階層が symlink（辿らない）・ブレース展開。引用した `/` で階層の数がずれる形と、読み違えうる `[…]`（`[[` で始まる・`[!]` `[^]` `[]…]`・中に引用や `\`・閉じない `[`）は、展開の有無によらず `opaque`・命令の位置・包みの後ろ・`find` `xargs` `rm` と書く命令・git の引数。再帰で読む物（`grep -r`・`rg`）は今の判定に加え、展開した名前も秘密の置き場の祖先かを見る。前提: 判定は bash の既定（`dotglob` `globstar` `nullglob` `extglob` が off、`GLOBIGNORE` 無し）とする。オーナーの `.bashrc` などでこれらを on にすると、`cat *` が `.env` に当たる。限界: 判定と実行の間に名前が増える（TOCTOU）のは、cwd の中の Edit を通すのと同じ限界。`*` は頭の `.` に当たらないので、`.env` が在っても増えても当たらない（`.*`・`.e*` は判定の時に在れば `secret`） | — |
| 通す型の決め方 | 通す型は、命令ごとの「通す引数の表」で決める。表に無い引数は訊く | — |
| 危険の基準 | 戻せない消去か上書き（履歴の書き換え・再帰の削除・リポジトリや表の削除）と `sudo`。**書くと後で勝手に実行される置き場への書き込み**（#50 の決定 3。表はコードの定数 `AUTORUN`）: シェルの起動（`~/.bashrc` `~/.bash_profile` `~/.bash_login` `~/.bash_logout` `~/.bash_aliases` `~/.profile` `~/.zshrc` `~/.zshenv` `~/.zprofile` `~/.zlogin` `~/.config/fish/` `~/.inputrc` `~/.pam_environment` `~/.xprofile` `~/.xinitrc` `~/.config/environment.d/`）・自動の実行（`~/.config/systemd/` `~/.config/autostart/` `~/.local/share/systemd/` `/etc/` `/usr/local/bin/` `/usr/local/sbin/` `~/.local/bin/` `~/bin/` `/var/spool/cron/` `~/.config/cron*` `~/.cargo/env` `~/.cargo/bin/`）・道具の設定で命令が走る物（`~/.gitconfig` `~/.config/git/` `~/.ssh/config` `~/.ssh/authorized_keys` `~/.ssh/authorized_keys2` `~/.ssh/rc` `~/.npmrc` `~/.config/npm/` `~/.nvm/` `~/.claude/` の `settings.json` `settings.local.json` `skills/` `agents/` `commands/` `hooks/` `plugins/` `rm-guard/` `CLAUDE.md`・`~/.claude.json` `~/.local/share/claude/versions/` `~/.codex/` `~/.config/self-agent-next/` `~/.local/share/self-agent-next/` `~/.vimrc` `~/.config/nvim/` `~/.tmux.conf` `~/.config/tmux/`）と、Server の置き場（データ・設定・ソケット。`SAN_DATA_DIR`・`XDG_*` で変えても実際の場所）と動いている Server のコードの根（起動時に `import.meta` から求めて判定に渡す）。当てる操作は Write・Edit・MultiEdit・NotebookEdit と、Bash の出力の付け替え・`tee`・`cp` `mv` `ln` `install` の行き先（`-t` は束ねた `-at`・くっつけた `-t/x`・`--t=x`・`--target x` の略も。行き先が無ければ最後の位置の語で、`-S` `-m` などの値は位置の語から除く。`cp` `ln` `install` の元には付けない）・`install -d`・`mv` の元と行き先・`sed -i`・`sort -o`・`git --output`・`chmod`・`chown`・`chgrp`・`touch`・`mkdir`・`truncate`・`unlink`・`shred`・`dd of=`・`rm`。`mv`・`rm` は置き場の祖先・置き場そのもの（`mv x ~/.config`・`rm -r ~/.config`）にも付ける。先は、書いたまま・実体（symlink・`..`・`$HOME`・`~` を越えて）・親だけ実体に解いた道（最後の symlink を辿らない。その道が cwd の外なら `outside` にも当たる）の 3 つで比べる。先の無い symlink は readlink で辿る（40 回まで。`realLoose` の全部に効くので、cwd の中の `dl -> ~/.bash_profile` への書き込みは `outside`）。最後の階層のグロブは当たりうる名前で、途中の階層のグロブ（`tee ~/.loca?/bin/x`）は階層ごとに当たりうるかで見る。cwd の中の同じ名前（`<cwd>/.bashrc`）には付かない。型は変えない（`outside`・`secret`・`guard`・`self` のどれでも印だけ足す）。危険は必ず訊く型の部分集合。カードに `danger:true` が付き、許可には `confirm:true` が要る（Server が守る。2 段目のボタンの位置は画面の決まり。#26） | — |
### 5.4 許可の組（`policy`）と、保存で断る物
- 形は `Policy`（§3.2）。`bash_allow` は「命令 + 副コマンド」の接頭辞（例 `npm test`・`npm run check`）で、§5.2 の 3 で読んだ後の語の並びと比べる（文字列の頭の一致ではない）。`tools_allow` は道具の名前そのまま（例 `WebFetch`）
- **422 で断る**（A7・A8）: 空・`*` ／ 必ず訊く型に当たる項目 ／ **必ず訊く型の接頭辞になる項目**（`git`・`gh`・`gh pr`・`gh api`・`npm`・`pnpm`・`yarn`・`docker`・`systemctl`・`loginctl`・`tailscale`・`rm`・`find`・`san` など、語を足すと必ず訊く型に届く物）／ 包みとシェル（`sudo` `env` `xargs` `bash` `sh` `zsh` `eval` `nohup` `time` `timeout` `nice` `command` `exec`）で始まる項目 ／ `tools_allow` の `Bash`・`Edit`・`Write`・`NotebookEdit`（丸ごとの許可）と、必ず訊く型に当たる `mcp__*` の名前
- **設計の限界**: cwd の中の Edit は通すので、`package.json` の scripts を書き換えてから許可済みの `npm test` を走らせれば任意の命令に届く
- **422 で断る（処理系と外への口）**: 1 語だけの `node` `python` `python3` `perl` `ruby` `awk` `bash` `sh` `deno` `bun` `php` `lua` `cargo` `go` `npm` `pnpm` `yarn` `pip` `uv` `gem` `brew` `apt` `kill` `pkill` `killall` `systemctl`（`make` は 1 語で保存できる。`node --test`・`npm test`・`npm run <名前>`・`make <的>`・`pytest`・`tsc`・`./scripts/x.sh` のような決まった入口は保存できる）／ `ssh` `scp` `rsync` `curl` `wget` `nc`・`docker exec`・`docker run`・`kubectl exec`・`vim` `vi` `nano` `emacs`・`man` `sqlite3` `psql` `mysql` `redis-cli` で始まる項目の全部 ／ scope の外へ出る命令（§5.3 の `self`。`busctl`・`gdbus` の 1 語や `busctl --user call` など。語を足すと届く物も。`busctl --user list`・`gdbus introspect` のような読むだけの形は保存できる。#50）／ `tools_allow` の `CronCreate` `RemoteTrigger` `Workflow` `SendMessage` `Skill`
- **保存した項目でも当てない（訊く）**: 足した語に `-e` `-c` `-r` `-E` `-P` `--eval` `--require` `--import` `--loader` `--shell` `--script-shell` `--userconfig` `--pager` が在るとき、足した語か `--opt=値` の値が cwd の外（`/tmp` も）を指すとき、`npm install -g`・`cargo publish`・`cargo install`・`go install`・`pip install --user`（絶対パス）のとき。命令はパスのまま比べる（`./scripts/x.sh` は `scripts/x.sh` に当てない）
- 許可の組に実行系（`npm run`・`node`・`make` など）を入れるのは、その作業フォルダを信頼する事と同じ（#26 で承認カードと許可の組の画面に出す）
### 5.5 必ず訊く型を外せなくする守り（S5）
1. 表はコードの定数。設定ファイル・DB・API から読まない。判定は必ず訊く型が先なので、`policy` に何が入っていても（DB に直に書かれても）通らない。保存の 422（§5.4）は 2 枚目
2. **基盤の側の設定で先に通ってしまう道を塞ぐ**: Claude Code の allow の規則に当たる呼び出しは `canUseTool` に来ない【推: 型の `allowedTools` の説明】。この機械の user の設定には、必ず訊く型に当たる allow が 1 件在る【確: 2026-12-15 に見た】。`TurnSpec.forceAsk`（= `Gate.mustAsk`）が true の呼び出しを、アダプタが必ず permission_request にする（#50 の決定で、訊く物すべてに広げた。8）
3. **#18 の最初の作業は実物の確認**（アダプタを書く前。2〜3 ターン）: 一時リポジトリの `.claude/settings.local.json` に `Bash(git commit:*)` を許した上で `git commit --allow-empty` を頼み、(i) SDK の `hooks.PreToolUse` の呼び戻しが `disableAllHooks:true` の下でも走るか (ii) そこで返した `permissionDecision:"ask"` が allow の設定に勝って `canUseTool` が呼ばれるか、を見る
4. 結果ごとのアダプタの形（**どれでも `Runtime`・`TurnSpec`・`Event` は変わらない**。変わるのは `runtime/claude/` の中だけ）: (a) 両方通る → PreToolUse で ask に倒し、`canUseTool` で受ける ／ (b) 呼び戻しは走るが ask が勝たない → PreToolUse の呼び戻しの中で permission_request を出して答えを待ち、allow / deny を返す（matcher の `timeout` を承認の時間切れより長くする）／ (c) 呼び戻しが走らない → `disableAllHooks` をやめ、`settingSources` から user を外して要る物（CLAUDE.md・MCP）を渡し直す（arch §9 の案 b。D9 から外れるので設計に戻して決める）。`settings.permissions.ask` に接頭辞を渡す形は、§5.2 の読み方を表せないので使わない
5. 自分で自分を承認しない: 子の環境に `SAN_TURN=<turn_id>` を置く。CLI は `SAN_TURN` が在ると `approve` `deny` `answer` `project add|set` `device *` `discord *` を終了コード 3 で断る。命令の側も `self` の型で必ず訊く
   - **Server が要求元を見る**（#50。`os/peer.ts`）: 印（`X-San-Turn`。子の環境の `SAN_TURN` を CLI が写す自己申告）は `env -u SAN_TURN`・自前の HTTP・`node -e` で外れる。ソケット経由の承認系・設定系（`marked` の API と A18）では、相手の pid の `/proc/<pid>/cgroup` に `san-` で始まり `.scope` で終わる単位が在れば 403 `marked_origin`、確かめられなければ 403 `origin_unknown`（要求元を確かめられなかった）。印の検査も残す（どちらかで断る）。CLI はどちらも終了コード 3。A18 は gate が断り、audit の `approval.refuse_marked` に `reason`（`header` / `peer` / `unknown`）を残す。D2a からは入口を決めるため、ソケットの全部の要求で調べる（読む・発言・止めるは turn でも今までどおり通す。unknown の扱いは §4.1 の入口の 7）
   - 相手の pid の取り方: Node に SO_PEERCRED の口が無いので、受けた繋がりの inode（`_handle.fd` を `fstat`）を `ss -H -x -p`（絶対パス・引数固定・2 秒）で引く。ss は名前（プロセス名・ソケットのパス）を逃がさずに出すので、改行で行を作られ得る前提で読む: 相手の inode は自分の側の行だけから取り（2 通り以上なら unknown）、相手の pid は `/proc/<pid>/fd/<fd>` が `socket:[相手の inode]` を指す物だけ使う。確かめた pid のどれかが scope の中なら turn。1 回 13〜17ms【確: m0-results.md「#50 要求元の見分け」】
   - **口の unit（D2a。`docs/design/discord.md` §3.4）**: 相手の pid の cgroup（`0::` の行）の最後の単位が `self-agent-next-discord.service` / `self-agent-next-hand.service` に**完全一致**し、`systemctl --user show -p Transient -p FragmentPath -p DropInPaths -p ActiveState -p ControlGroup`（絶対パス・引数固定・2 秒）で `Transient=no`、`DropInPaths` が空、`ActiveState=active`、`ControlGroup` が相手の cgroup（`0::` の道）と一致、`FragmentPath` が `${XDG_CONFIG_HOME:-~/.config}/systemd/user/<名前>` で lstat で通常のファイル（symlink でない）・持ち主が自分、の時だけ `via=discord` / `via=hand`。pid・開始時刻（`/proc/<pid>/stat`）・unit で覚える（64 まで。確かめられなかった時は覚えない）。1 回 10〜15ms【確: 2026-12-18】。scope の中が先（口の名前の下でも turn）。名前の頭が口の名前で完全一致でない単位（`-x` を足す・下の cgroup・別の型）・一時の unit・置き場の違う unit・drop-in の在る unit・symlink や持ち主の違う unit ファイル・確かめられない・持ち主が口とほかに混ざる → suspect（全部の API で 403 `origin_suspect`）
   - **A18 の `via=discord`（D2a）**: 本文の `actor_user_id` = 設定の `discord.owner_user_id`・`message_id` = A26 で登録したカードの投稿・`input_sha256` = 台帳の `approvals.input`（JSON の文字列。UTF-8）の SHA-256 の 16 進 64 字、を gate が照合（同じ長さなら定数時間で比べる）。3 項目のどれかが欠ける・形が違う（文字列でない・空・64 字を超える）時も 403。外れたら 403 `discord_mismatch`、設定が空なら 403 `discord_owner_unset`。audit `approval.refuse_discord` に、外れた項目の種類（`reasons`: `missing` `actor` `message` `card_unregistered` `input` `owner_unset`）と、押した人の id が在ればその SHA-256 の頭 8 字（`actor`）を残す。id そのもの・ハッシュ・投稿の本文は残さない。A26 の `content_sha256` は口の側の検査用（投稿の本文を確かめる。§3.3 の 4）で、Server は照合に使わない。`via=hand` は経路の段で 403、gate でも `approval.refuse_hand` で断る（2 枚目）
   - 同時に来た要求の ss は 1 本にまとめる（走っている間に来た要求は次の 1 本を一緒に待つ。結果は使い回さない）。`_handle.fd` は Node の内部の口なので、起動時に自分のソケットに繋いで 1 回試し、unknown なら stderr に 1 行残して A3 の `peer_check` を `broken` にする（待ち受けは止めない）
   - Linux だけ。ほかの OS では調べず印だけで断り、起動時に 1 行残す（Mac は M7 で決める）。TCP は対象の API に端末の Cookie が要る（子は持たない）ので調べない
   - **限界**: cgroup も柵ではない。子は Server と同じ uid なので、`systemd-run --user --scope` で別の scope に出られる（`systemd-run` は `self` で必ず訊く）。`systemctl --user`・`busctl`・`dbus-send`・`gdbus` で systemd に新しい scope を作らせる・自分を移すこともでき、`/sys/fs/cgroup/…/cgroup.procs` への書き込みでも出られる。これらと `tmux`・`screen` で在るセッションへ命令を送る形・`ssh`・`at` / `crontab` は `self` で必ず訊き、許可の組にも保存できない（§5.3・§5.4。#50）。`python3 -c` などの中は読めないので既定で訊くだけ。同じ uid なので台帳（SQLite）を直に開いて書くこともできる。それでも、環境の値を 1 つ外すだけで抜けた印の自己申告よりずっと強い
6. **設定ファイルの env を子に届かせない**（#38。`runtime/claude/settings-guard.ts`）: `settingSources` を絞らない（D9）ので、user・project・local の `settings.json` の `env` は子の claude と Bash に入る【確: m0-results.md「#38」】。flag 層（SDK の `settings`）の `env` はそれらに勝つ【確】ので、ターンを起こす前に次を読んで戻す: `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`（user）・`<cwd>/.claude/settings.json`・`<cwd>/.claude/settings.local.json`・cwd（`realpath` で実体に直す）から上に辿って最初に `.git` が在るフォルダの `.claude/settings.local.json`。`.git` がファイル（worktree）なら、`gitdir:` と `commondir` から本体の根を解き、本体の根の `.claude/settings.local.json` も読む（worktree の中でも本体の根の物が子に入る【確】）。同じ物は 1 回。ファイルが無いのは正常
   - 読むのは通常のファイル（symlink は実体）で 1MiB 以下の物だけ。`O_NONBLOCK` で開いて `fstat` で確かめる（FIFO で固まらない）。そうでない物・`.git` のファイルを解けない物は、user 側でも断る
   - (a) どれかの `env` に在る名前は全部、`settings.env` で「アダプタが子に渡す環境の値（無ければ `""`）」に戻す。例外: user の設定の env の名前で `claude.env_allow` に在る物は戻さない（user の値が届く）。プロジェクト側に同じ名前が在れば、user の値を `settings.env` に明示して入れる（プロジェクトが上書きできない）
   - (b) 認証と行き先・子の起動に効く名前（`ANTHROPIC_BASE_URL` `ANTHROPIC_API_KEY` `ANTHROPIC_AUTH_TOKEN` `ANTHROPIC_CUSTOM_HEADERS` `ANTHROPIC_UNIX_SOCKET` `ANTHROPIC_BEDROCK_BASE_URL` `ANTHROPIC_VERTEX_BASE_URL` `ANTHROPIC_FOUNDRY_BASE_URL` `ANTHROPIC_FOUNDRY_API_KEY` `CLAUDE_CODE_USE_BEDROCK` `CLAUDE_CODE_USE_VERTEX` `CLAUDE_CODE_USE_FOUNDRY` `CLAUDE_CODE_OAUTH_TOKEN` `HTTP_PROXY` `HTTPS_PROXY` `ALL_PROXY` `NO_PROXY` と小文字の 4 つ `NODE_EXTRA_CA_CERTS` `NODE_TLS_REJECT_UNAUTHORIZED` `SSL_CERT_FILE` `SSL_CERT_DIR` `NODE_OPTIONS` `LD_PRELOAD` `LD_LIBRARY_PATH` `BASH_ENV` `ENV`）は、ファイルに無くても常に同じ形で戻す。空で戻してもサブスクのまま通り、project の `HTTPS_PROXY` も残らない【確】
   - (b') 置き場の名前（`PATH` `HOME` `XDG_CONFIG_HOME` `CLAUDE_CONFIG_DIR`）は、子の環境に在ればその値に戻す。無ければ `""` で入れず（置き場が壊れる）、どれかの設定ファイルの env に在れば断る
   - (b)(b') の名前は `env_allow` に入れられない（設定の読み込みが、前後の空白を落とし大文字小文字を無視して比べて断る。名前は `^[A-Za-z_][A-Za-z0-9_]*$` だけ）。`SAN_TURN` は子に渡す値に戻るので壊れない
   - (c) プロジェクト側のファイルのどれかに、命令を走らせる・認証や行き先を変える鍵（`apiKeyHelper` `awsAuthRefresh` `awsCredentialExport` `otelHeadersHelper` `customHeadersHelper` `proxyAuthHelper` `gcpAuthRefresh` `processWrapper` `policyHelper` `fileSuggestion` `statusLine` `subagentStatusLine` `sshHostCommands` `forceLoginMethod` `forceLoginGatewayUrl` `gatewayInternalNetworks`）が在る、または JSON として読めない（`env` がオブジェクトでないのを含む）→ 子を起こさず `error(kind=runtime)`。文にはファイルの場所と鍵の名前だけ（値は出さない）。user の設定の helper は断らない。user の設定が読めないときも、戻す名前が分からないので断る。`hooks` は `disableAllHooks` で止める
   - (d) **plugin**（#50 の決定 4）: プロジェクト側のファイルのどれかに `enabledPlugins` が在れば、そこに出てくる名前と user の設定の `enabledPlugins` の名前の全部を、flag 層の `settings.enabledPlugins` で「user の値（無ければ `false`）」にする（プロジェクトは plugin を点けも消しもできない）。flag 層はプロジェクトの値に勝つ【確: m0-results.md「#50 の 4」】。名前ごとに重なるか全部を置き換えるかは型に書かれていないので、user の名前も明示する。どれにも無ければ `enabledPlugins` を渡さない。プロジェクトの `enabledPlugins` がオブジェクトでなければ断る。plugin の取得元・設定を変える鍵（`extraKnownMarketplaces`・その別名 `additionalMarketplaces`・`pluginConfigs`・`syncClaudeAiPlugins`）が在れば (c) と同じく断る。`strictKnownMarketplaces` `allowedMarketplaces` `blockedMarketplaces` `disableCommandPluginSources` `pluginSuggestionMarketplaces` `allowedChannelPlugins` `pluginTrustMessage` は managed の設定でしか効かず、`prependPlugins` `appendPlugins` はプロジェクトでは無視される（型の説明）ので見ない
     - 影響: プロジェクト / local の範囲で入れた plugin は作業セッションでは無効になり、local で切った plugin は点き直る。`extraKnownMarketplaces` を commit しているリポジトリはターンが起きない
   - 表はコードの定数。`disableAllHooks:true` は残す
   - 限界: 読んでから子が起きるまでの間の差し替えと、ターンの途中の書き換えは、次のターンの読みで初めて効く。その間の守りは、常に戻す (b) の表と、`.claude/` への書き込みを必ず訊く承認の型（§5.3）だけ
7. **skill の `` !`cmd` `` を止める**（#50）: skill・slash command の本文の `` !`cmd` `` は、読み込まれた時に `PreToolUse` の呼び戻しも `canUseTool` も通らずに走る。allow の設定に当たる命令なら訊かれずに走るので、必ず訊く型も素通りになる【確: m0-results.md「#50」】。アダプタは flag 層の `settings` に `disableSkillShellExecution:true` を必ず入れる（命令は走らず、本文には置き換えの文が入る【確】）。設定・`TurnSpec` から外す口を作らない（`claude.disable_hooks` でも外れない）。6 の `settings.env` と同じ flag 層の `settings` に一緒に入る
8. **san の判定で全部決める**（#50 の決定 2。オーナーの決定 2026-12-18）: 作業セッションでは、Claude 側の allow（user の `~/.claude/settings.json`・プロジェクトの `.claude/settings*.json` の `permissions.allow`・skill の `allowed-tools`）は効かず、san の判定（通す型・許可の組）だけが効く。skill を `/p` で使うと `allowed-tools` の命令が `canUseTool` に来ずに走った【確: m0-results.md「#50」の PR #55】ので、2 の倒し方を必ず訊く型から「判定が訊く物すべて」に広げた
   - 口: `TurnSpec.judge(tool, input)` が `"ask" | "pass"` を返す（`forceAsk` を一般化）。core が `Gate.judge(cwd, policy, tool, input)` に束ねる。`Gate.judge` は `Gate.ask` と同じ判定（`effectivePolicy` + `rules.judge`）
   - アダプタ: `PreToolUse` に来た呼び出しは、道具の種類を問わず（Bash・Edit・Write・Read・Grep・Glob・WebFetch・MCP・Skill・Task/Agent・未知の道具）全部判定に掛ける。ask → `permissionDecision:"ask"`（allow に勝ち、`canUseTool` に来て承認カード）。判定が投げたら ask。pass → 何も返さない（allow を返さない。Claude 側の deny を上書きしないため【確: deny は効く】）。pass の物が `canUseTool` に来たら、`PreToolUse` の結果（tool_use_id で覚える）で allow し、permission_request を出さない（判定し直さない）。質問（AskUserQuestion）は常に question にする
   - Skill の呼び出し自体は既定で訊く（読む道具でなく、`tools_allow` にも入れられない）。skill を Skill ツールで使うと、Skill のカードと、その後の命令のカードの 2 枚になる
   - 影響: user の設定の `permissions.allow` は作業セッションでは効かない。よく使う命令はプロジェクトの許可の組（§5.4 の `bash_allow`・`tools_allow`）に入れる。Claude 側の deny は効く
   - 残る素通り: `PreToolUse` を通らずに走る道（skill の `` !`cmd` `` は 7 で止めた。ほかは実測では見つかっていない）。下請けのエージェント（Task/Agent）の中の呼び出しも `PreToolUse` に来る【推: SDK の型の `agent_id`（下請けの中から呼ばれた時に在る）】。判定から実行までの間の差し替え（symlink など）
9. **オートモード**（D5b。`docs/design/discord.md` §3。設定 `claude.permission_mode`、既定 `"auto"`）: 8 は `"cards"`（退き先）の時の形。`"auto"` では `permissionMode:"auto"`・`askWhenAutoModeCannotCheck:true`・flag 層の `autoMode.hard_deny`（`"$defaults"` + 固定の 4 文。adapter の `HARD_DENY`）を渡す
   - PreToolUse: `TurnSpec.card`（= `Gate.card`。`Verdict` の危険の印か、`kinds` に `self` `remote_destroy` `secret` `guard`。`guard` はオーナーの決定 2026-12-19）が true の物と AskUserQuestion だけ ask。ほかは何も返さない（分類器へ。allow は返さない）。判定が投げたら ask。init で auto と確かめる前・止めた後の呼び出しは deny
   - `canUseTool` に来た物は全部 permission_request（覚えで通さない）。`Event.permission_request.auto`（`decisionReasonType`・理由・`autoModeUnchecked`）を付け、`Gate.ask` は判定が通すでも行を作る（rule は `classifier` / `auto_unchecked` / `auto`。判定が訊く物は判定の型）。分類器の理由の物（`decisionReasonType=classifier`、無ければ理由の文で見分ける。見分けられない物も含む）は 1 ターン 5 枚まで、6 枚目は deny して `error(kind=runtime, cause=card_limit)`。カードの全部は 20 枚まで（21 枚目で `cause=card_total`）。分類器の理由と断りの行は `src/outlet` の伏せを通す。`san status` に `permission_mode` を出す
   - `init.permissionMode` が `"auto"` でない（無いも同じ）・途中の `system/status` の `permissionMode` が auto 以外 → `error(kind=runtime, cause=not_auto)`「オートモードで起きなかった」。core は failed にし、audit `turn.auto_stop` に cause
   - 人を通さずに断られた物（`system/permission_denied`・`PermissionDenied` の呼び戻し・result の `permission_denials`。canUseTool に来た物と san が断った物は除く）は tool_use_id ごとに 1 回 `Event.auto_denied` → 会話の行「分類器が止めた: …」と audit `turn.auto_denied`（道具の名前と理由の型だけ）
   - fingerprint は auto の時だけ `"auto"` と `HARD_DENY` を足す（文がモデルに見える）。`"cards"` の値は変わらない
   - **層の守りの足し**（#85）: auto では flag 層に `autoMode.classifyAllShell:true`（user・project の `permissions.allow` に当たる Bash・PowerShell も分類器へ【確: m0-results.md「#85」】）と `disallowedTools:["EnterPlanMode","ExitPlanMode"]`（plan に入るとオートモードから外れて止まるので渡さない。それでも status が `plan` になれば今までどおり止める）を渡す。fingerprint にも両方を足す（auto の値は 1 回だけ変わる）。settings の層の配列は足し合わされる（flag 層で落とせない）【確: `resolveSettings`】ので、6 と同じファイル（user・project・local）の `autoMode.allow` に `"$defaults"` 以外の規則が在れば子を起こさない（文に直し方「その規則を外すか、設定 `claude.permission_mode` を `cards` にする」。`autoMode`・`allow`・`soft_deny`・`environment` の形が違う時も）。flag 層には層の中身に関わらず常に `soft_deny:["$defaults"]` を渡す（どの層の `soft_deny` も既定の規則を置き換えられない。fingerprint に入る）。`hard_deny` は通す（制限の側）。`environment` も通すが、分類器の信頼先を広げうるので project・local の層に在れば知らせる（user の物は数えない）。知らせだけで断らない物: `soft_deny`（数）・Bash・PowerShell 以外の `permissions.allow`（数と道具の名前。括弧の前で、英数字・`_`・`-` の 64 字までの形に合う物を 10 個まで。合わない物は「ほか N 件」）・`permissions.additionalDirectories`（数だけ。パスは出さない）・project・local の `environment`（数だけ）。ターンの始めの前に `Event.notice`（kind `auto_settings`）→ core が MCP と同じく理由ごとの行と journal に 1 行（BusEvent は出さない）。`"cards"` ではどれも見ない
### 5.6 窓口の流れと時間切れ
- `permission_request` → core が `Gate.ask`（Claude Code が自分の規則で通した物は来ない。来た物と PreToolUse で ask に倒した物を見る。§5.5 の 8 で、san の判定が訊く物は全部来る）。通す → その場で allow（行は作らない。lines に道具の行だけ残る）。訊く → approvals の行 + notices の行（鳴る）+ `BusEvent`
- 時間切れは **Server のタイマー**: `expires_at = 作った時刻 + approval_timeout_min`（既定 15。設定で 1〜20。20 分までは待てる【確: m0】）。切れたら `expired`・via=timer・基盤に deny（「時間切れで拒否」）・audit。notices の行は残り、鳴らし直さない。起動時にも切れた行を掃く。答えと同時のときは §2 の先勝ち
- 質問は同じ行（kind=question）。答えは `answers` で返し、lines に「オーナーの答え」として残す。時間切れは deny
- 答え・拒否・時間切れ・取り消しは全部 audit に残す（`via`・`device_id`）
### 5.7 MCP サーバーの起動（#43。`runtime/claude/mcp-user.ts`）
- **目的**: 登録したリポジトリの `.mcp.json`（と local 範囲・プラグイン・エージェント定義の `mcpServers`）のサーバーが、承認なしで起きる経路を塞ぐ。今の起こし方では、未信頼の一時フォルダの `.mcp.json` の stdio のサーバーが確認なしで起きる【確: m0-results.md「#43」の T1】
- **常に strict・外せない**: アダプタは `strictMcpConfig:true` を必ず渡す。設定・`TurnSpec`・API に切る口を作らない。起きるのはアダプタが `mcpServers` で渡した物だけ（strict で `.mcp.json` のサーバーは起きない【確: T1】。エージェント定義の frontmatter の物も strict では起きない【型: `strictMcpConfig` の説明「on-disk agent frontmatter — including subagent frontmatter MCP」。実測では strict 無しでも起きず、原因は未切り分け（T4）】）
- **渡す物**: `${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json` の直下の `mcpServers`（user 範囲）のうち、名前が `^[A-Za-z0-9_-]{1,64}$` で、型が stdio（`type` 無しを含む）・http・sse で、要る項目（stdio は空でない `command`、http・sse は `http:`・`https:` の `url`（`new URL` で確かめる））と知っている項目（`args` は文字列の並び、`env`・`headers` は文字列の値の表、`timeout` は数、`alwaysLoad` は真偽）の型が合う物を全部。知らない項目はそのまま渡す。64 個まで（超えた分は落とす）。ターンごとに読み直す。相対の `CLAUDE_CONFIG_DIR` は使わず `$HOME` に倒す。`projects[…]` と cwd の下は読まない。渡した物は strict でも `connected` になり、http の物も `needs-auth` に落ちない【確: T2】
- **読めないときは空**: ファイルが無い・読めない（通常のファイルでない・16MiB を超える。§5.5 の 6 と同じ読み方で、上限だけ大きい。頭の BOM は取り除く）・JSON でない（claude 自身が書いている最中に当たった時のため、50ms 空けて 1 回だけ読み直す）・`mcpServers` がオブジェクトでない → `mcpServers:{}` で起こす（断らない）。名前・型・形の違う項目と、64 個を超えた項目は 1 つずつ落とし、名前が決まりに合わない（bad-name）→ 型・形が違う（bad-shape）→ 数の上限（too-many）の順に 1 つの理由へ数える。中身（env・headers・URL・命令の引数）と名前はログ・audit・Event・エラーの文に書かない。無いのは正常なので何も出さない
- **claude.ai のコネクタ**: strict では起きない（`mcpServerStatus()` から消える）【確: T3】。M1 はコネクタ無しで進める（オーナーの決定）。戻すなら後の段で（strict を外さずに戻す道は未確認）。手がかり: `mcpServers` に `claudeai-proxy` 型を明示で渡す形が SDK の型に在る（未確認。後の段）
- **承認の側**（§5.3）: `claude`（`npx`・`bunx` 越しの `@anthropic-ai/claude-code` も）の `mcp add` `add-json` `add-from-claude-desktop` `remove` `reset-project-choices`・`config set`・`plugin`/`plugins` の `install` `enable` `marketplace add`・`install` `update` `setup-token` `login` `logout` は必ず訊く `self`。`claude` を 1 語で許可の組に入れられない（422）。`~/.claude.json`（と `~/.claude.json.*`・`~/.claude/backups`）を読むのは `secret`
- **知らせ方**（#50。オーナーの決定 2026-12-18）: 読めない・一部を落とした時、アダプタは理由ごとに `notice`（kind=`mcp_degraded`）の Event を 1 つ出す（§3.1）。core はそれを (1) 会話の流れの `system` の行にする: 「MCP の設定を読めなかったので、MCP 無しで起こした（理由: JSON でない）」「MCP の 2 個を渡さなかった（理由: 名前が決まりに合わない）」。理由は種類と数だけで、パス・名前・値・URL は書かない。同じセッションで前のターン（notice が来た・`started` まで来た最後のターン）にも在った理由は出さず、理由が変わった・直った後にまた起きたらもう一度出す。(2) 同じ理由の種類で、この Server の起動中に初めての時だけ `BusEvent` の `mcp_degraded` を出し、stderr（journal）に理由の種類とセッション id だけの 1 行を書く（§3.2。知らせは M4 の Discord で繋ぐ。notices の行にはしない: あなたの番になり、片付けが要るため）。どちらも覚えはメモリだけで（`started` で理由が無ければ消す）、Server を起こし直すと最初の 1 回がまた出る
- **M2 以降**: プロジェクトの `.mcp.json` を承認つきで使う道・プラグインの MCP（M1 では失う）・コネクタ

## 6. 枠待ちとやり直し（#21。数値は arch §2.3・#21 の追記・今の self-agent の #483 の決定のまま）
- 枠の行は `quota` の Event のたびに upsert（`QuotaPolicy.seen`。毎ターン 1 回来る【確: m0】）。鍵は「基盤・account・window」で、窓が複数在れば行も複数。account は設定の `accounts.<基盤>`
- **塞がっている** = その基盤・account のどれかの窓が `status='rejected'` かつ `resets_at` が在り、今 < `resets_at`。`blockedUntil` はその中の最も遅い時刻。その間、その基盤の queued は始めない。別の基盤へ付け替えない
- **`error(kind=quota)` の解ける時刻**: (1) Event の `resetsAt`（そのターンの rejected の値）→ (2) 無ければ、台帳の同じ基盤・account の rejected の行のうち、10 分以内に見た物の最も遅い `resets_at` → (3) それも無いとき、`caps.quotaResetTime` が true の基盤（Claude）は **failed**（知らない形を枠待ちに入れない。#483 の決定「時刻が取れないときは自動にしない」）、false の基盤（M5）は既定の待ち 30 分（arch §2.3。M1 では偽の基盤のテストだけ）
- **自動**にする条件: 今 − 10 分 ≤ 解ける時刻 ≤ 今 + 24 時間、かつ `attempt < 3`。合えば `retryDueAt = max(解ける時刻 + 60 秒, 今 + 5 分)` で quota_wait。鳴らさない・notices も作らない。合わなければ failed（`error_kind='quota'`）で、あなたの番に出る
- 24 時間の判定に使う時刻は `max(解ける時刻, その基盤・account の blockedUntil)`（別の窓が先まで rejected なら、近い窓が解けても進めないので failed）
- 放つのは **古い順に 1 件**（`created_at`）。前のやり直しのターンが **終わってから 10 分** は次を放たない。放つのは quota/retry のタイマーで、ターンを作るのは core（`TurnControl.retry`）。同じ会話を resume し、決まった文（「利用枠が解けました。止まった所から続けてください」）を origin=retry で送る（同じ発言の送り直しはしない）
- 取り消し: ［やり直さない］・待ちの間のオーナーの発言・［止める］。予約は台帳（`turns.retry_due_at`）に在り、再起動をまたぐ（起動時に quota/retry が読み直す）。全体を止める設定は足さない

## 7. 認証（#23）
> この節（ヘッダ・端末の Cookie・合言葉）は、D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10
- **ヘッダ**: `Tailscale-User-Login` を設定の `owner_login` と比べる（大文字小文字は無視）。値はログ・audit・DB に書かない。`127.0.0.1` に直に繋げば偽れるので、これだけで通すのは段 1 まで
- **端末の Cookie の発行**（オーナーの決定。2026-12-15）: SSH 先で `san device pair`（A24）→ 合言葉つきの URL（`<public_origin>/#pair=<code>`）が出る → その端末のブラウザで 1 回開くと A21 を呼び、`Set-Cookie: san_device=<乱数 32 バイトの base64url>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=34560000`。最初の訪問で黙って発行しない（ヘッダを偽れる所から Cookie も取れてしまう）
- **合言葉**: 乱数 16 バイト（128 bit）以上の base64url。1 回きり（使ったら捨てる）・期限 10 分・誤りが 5 回で捨てる・同時に生きているのは 1 つ（出し直すと前の物は無効）。メモリにだけ持ち、ログに出さない
- **保管**: DB には Cookie の値の SHA-256 の 16 進だけ（`devices.token_hash`）。照合は `timingSafeEqual`。失効は `revoked_at`。`last_seen_at` は 1 時間に 1 回だけ更新
- 段 2 が要る操作: 承認の答え（A18）・プロジェクトの登録と許可の組（A7・A8）・端末の一覧と失効（A22・A23）。設定ファイルは API から書かない。限界: 同じ uid のプロセスはソケットも DB も触れる。事故の防止で、悪意の防止ではない（arch §8.2）

## 8. 置き場と名前
> `ポート`・`外から` の行、設定の `port`・`owner_login`・`public_origin`、CLI の `device` は、D12（試験 2 でオーナーが Discord で 1 周を確かめた後）に消す。`docs/design/discord.md` §10
| 物 | 値 |
|---|---|
| データ | `${XDG_DATA_HOME:-~/.local/share}/self-agent-next/ledger.sqlite`（控えは同じ場所）。`SAN_DATA_DIR` で差し替え（テスト・M3 の 2 台目） |
| 設定 | `${XDG_CONFIG_HOME:-~/.config}/self-agent-next/config.json`（0600）。`SAN_CONFIG` で差し替え |
| ソケット | `$XDG_RUNTIME_DIR/self-agent-next/api.sock`（フォルダ 0700・ソケット 0600） |
| 断る場所 | データ・設定の先が `~/.claude` の下なら起動しない。プロジェクトの登録も断る（A7） |
| ポート | `127.0.0.1:8810`（今の待ち受けに無い【確: `ss -ltn`】）。起動の前に衝突を確かめ、在れば終了コード 1 |
| 外から | `tailscale serve --bg --https=9445 http://127.0.0.1:8810`（オーナーが実行。9443・9444・8444 は使用中【確】。書き方は【推: #25 で確かめる】） |
| unit | `self-agent-next.service`。**`Restart=always`**（SIGTERM での終了でも上がり直す。V1）・`RestartSec=5`・`MemoryMax=1G`・`CPUQuota=200%`・`StartLimitIntervalSec=300`・`StartLimitBurst=5`（移行の失敗などで回り続けない）。`ExecStart=<node の絶対パス> <リポジトリ>/src/main.ts`・`WorkingDirectory=<リポジトリ>`。node のパスは導入の手順が `command -v node` で埋めて unit を書き出す（unit の中で nvm.sh を読まない） |
| scope | `san-<server_id>-<turn_id>.scope`（`MemoryMax`・`TasksMax` は設定）。ターンの終わりにも必ず止める |
| コマンド | `san`（`bin/san` を `~/.local/bin/san` に symlink） |
| 子の環境（R4） | 名前が `ANTHROPIC_` `CLAUDE_CODE_` `CODEX_` `OPENAI_` で始まる物と `CLAUDECODE` `GEMINI_API_KEY` `GOOGLE_API_KEY` を落とし、`SAN_TURN` を足す【確: m0 と同じ落とし方で `apiKeySource=none`】。#18 のレビューで `AWS_BEARER_TOKEN_BEDROCK` も落とし、`TurnSpec.env` で足せるのは `SAN_` で始まる名前だけにした |
| 設定ファイルの env | 上の落とし方は親の環境と `TurnSpec.env` だけを見るので、user・project・local の `settings.json` の `env` はここでは落ちない → §5.5 の 6（flag 層の `settings.env` で戻す） |
| 設定の項目（#16 が全部を一度に作る。後の issue は足さない） | `server_name`（文字列・必須）／`port`（8810）／`owner_login`（文字列。空なら TCP は全部 403）／`public_origin`（`https://…:9445`）／`timezone`（null = 機械の時刻帯）／`approval_timeout_min`（15）／`accounts`（`{"claude":"main"}`）／`webhook_url`（Discord の Webhook の形 `{content}` で POST。空なら送らない。ログに出さない）／`claude`（`{"disable_hooks":true,"model":null,"effort":null,"env_allow":[],"permission_mode":"auto"}`。`env_allow` は user の設定の env のうち子に渡す名前の並び（§5.5 の 6）。認証と行き先の名前は入れられない。#38 で足した。`permission_mode` は `"auto"` / `"cards"`（§5.5 の 9。D5b で足した））／`scope`（`{"memory_max":"2G","tasks_max":256}`）／`discord`（`{"owner_user_id":"","guild_id":""}`。数字だけ 20 桁まで。空ならオーナー未設定で `via=discord` の承認は全部 403。API からは書けない。D2a で足した）。知らない鍵は起動時にエラー |
| CLI の副コマンド（全部 `--json` 可。終了コード: 0 成功・1 失敗・2 使い方・3 印の在る所からの拒否） | `status`／`inbox`／`ack <notice>`／`project list\|add <name> <path>\|set <name> --policy <json>`／`session list\|new <project> [-m 文]\|show <id>`／`send <session> <文>`／`read <session> [--follow]`／`stop <session>`／`continue <session>`／`retry cancel <session>`／`approve <id> [--danger]`／`deny <id> [-m 理由]`／`answer <id> <答え…>`／`device pair\|list\|revoke <id>`／`discord off\|on`（A28。印の在る所からは 3）／`pin set\|clear\|status\|unlock`（A31〜A34。set は端末から字を出さずに 2 回読む。引数に取らない。印の在る所からは 3）／`cache-check`（Server の起動は unit の `ExecStart` で、CLI の副コマンドにしない） |

## 9. ソースの構成（1 ファイル = 1 issue。同じファイルを 2 つの issue が作らない）
| issue | 作るファイル（`src/` の下） | テスト（`test/` の下。src と同じ形で `<名前>.test.ts`） |
|---|---|---|
| #16 | `config.ts` `paths.ts` `lib/id.ts` `db/open.ts` `db/migrate.ts` `db/migrations/001-m1.sql`。`tsconfig.json` の include に `src` を足す | `config` `paths` `db/migrate`、`helpers/tmp-db.ts`（`/dev/shm` に一時 DB。無ければ `os.tmpdir()`） |
| #17 | `ports.ts` `runtime/types.ts`（この 2 つは型だけ）`lib/clock.ts` `runtime/fake.ts` | `runtime/fake`、`helpers/fake-clock.ts` |
| #18 | `runtime/claude/adapter.ts` `classify.ts` `env.ts` `probe.ts`、`os/scope.ts`（`Scopes` の実装）。`package.json`（SDK を dependencies へ） | `runtime/claude/*`（SDK の `query` と `spawn` を差し替える）、`os/scope` |
| #19 | `core/store.ts` `state.ts` `sessions.ts` `queue.ts` `recover.ts` `notices.ts` `bus.ts` `fingerprint.ts` `audit.ts` | `core/*`、`helpers/harness.ts`（一時 DB + 偽の基盤 + 偽の時計 + 偽の `Scopes`・`Gate`・`QuotaPolicy` で core を組む） |
| #20 | `approvals/rules.ts` `policy.ts` `gate.ts` | `approvals/*` |
| #21 | `quota/state.ts` `quota/retry.ts` | `quota/*` |
| #22 | `notify/webhook.ts` `notify/signin.ts` | `notify/*` |
| #23 | `main.ts`（配線は此処だけ）`http/server.ts` `auth.ts` `routes.ts` `sse.ts` `static.ts` | `http/*`（一時のソケットと空きポートで実際に待ち受ける） |
| #24 | `cli/san.ts` `cli/client.ts` `cli/commands/*.ts`、`bin/san` | `cli/*` |
| #25 | `web/index.html` `web/app.js` `web/app.css`、`deploy/self-agent-next.service` `deploy/install.md` | `ui-check` の手順（画面写し）。unit は手順どおりの実物の確認 |
- **繋ぎ目は `ports.ts`（§3.2）**。core（#19）は `Runtime`・`Scopes`・`Gate`・`QuotaPolicy`・`Clock` を引数で受け、`os/` も `runtime/claude/` も `approvals/` も `quota/` も import しない。#18 は `core/` を import しない。#20・#21 は `Gate`・`QuotaPolicy` の実装を出し（`QuotaPolicy` は組み立てのときに、基盤ごとの `caps.quotaResetTime` と account を受け取る）、#22 は `Bus` を聞く。**`main.ts` を触るのは #23 だけ**。`policy` の 422 の検査（`approvals/policy.ts`）と「承認を決める」関数（`approvals/gate.ts`）は `Gate` の口の外で、#23 の http が `approvals/` を直に呼んでよい
- OS に依る所は `os/scope.ts` だけ（arch §10）。他から `systemd-run`・`systemctl`・`/proc` を呼ばない。`Date.now()` と素の `setTimeout` を core・approvals・quota・notify で直に呼ばない（`Clock` を使う）
- 依存（`[ ]` の中は並べて進められる）: `#15 → [#16 | #17] → [#18 | #19] → [#20 | #21 | #22] → #23 → [#24 | #25]`。#19 は #16・#17 の後、#18 は #17 の後（#23 までに在ればよい）

## 10. issue ごとの受け入れ条件（全部、偽の基盤・偽の時計・一時 DB で。実物を呼ぶのは #18 と #25 の手の確認だけ）
M1 で満たす範囲: G2 は前半（起こした物を scope で止める・`pkill` 系は必ず訊く）まで。プロセスの道具は M2。V3・V4 のタスクは M4。V5 のうち Discord の口と他の Server は M3・M4（M1 は「基盤の子を kill しても Server が動く」と「知らせの出口を落としても動く」）。

| issue | 条件 |
|---|---|
| #16 | 新しい DB を開くと 11 表が在り、`schema_migrations` が 1 行。もう一度開いても変わらない |
| #16 | テスト用の移行を 1 つ足して開くと控えが 1 つ増え、中身は移行前の版。同じ版の控えが既に在っても上書きせず、もう 1 つ増える |
| #16 | 失敗する移行では例外になり、版・行・表が元のまま（G5） |
| #16 | 設定の知らない鍵・`~/.claude` の下の置き場はエラー。`conversation_id` の重複と、1 セッションに生きたターン 2 つは制約で弾かれる |
| #17 | 台本 7 種（文・道具・許可 → 許可 / 拒否の枝・質問・枠の上限・失敗・途中で投げる）が、書いた順の Event で返る |
| #17 | `hang` の途中で `cancel` すると `error(kind=stopped)` で終わる。`sleep` は偽の時計を進めた時だけ先へ行く |
| #17 | `ports.ts` と `runtime/types.ts` は §3 の宣言どおりで、型だけ（`import type` で読める）。テストの全件が、ネットワークとサインイン無しで通る（G6。`node:` と自分のファイル以外を import しない） |
| #18 | **最初に** §5.5 の 3 の実物の確認をして、結果（a / b / c）を PR に書く。c なら実装を止めて設計に戻す |
| #18 | 親の環境に `ANTHROPIC_API_KEY` 等を置いても、差し替えた spawn が受ける env に入らず、`SAN_TURN` が入る（R4）。`forceAsk` が true の呼び出しは、allow の設定を模した差し替えでも permission_request になる |
| #18 | 差し替えた `query` の流れが §3.3 の Event になる。`resetsAt` は ms。`classify` は §3.3 の表の各行にテストが在る。`probe` は `Sign-in ends: between A and B` の早い方を `expiresAt` にする |
| #18 | spawn の引数が `systemd-run --user --scope --unit=san-…` で始まり、成功・失敗・取り消しのどの終わりでも scope の停止が 1 回呼ばれる（G1）。`fingerprint` は同じ入力で同じ値、モデル・effort・追記の文のどれかが変わると変わる |
| #18 | 仕上げの手の確認 1 回（R1）: API キー無しで 1 ターン通り usage が残る／hooks が走らない／止めた後に子孫が残らない／途中で止めた会話を resume できる／質問の答えが通る |
| #19 | 登録済みのプロジェクトでセッションを作り 2 回発言すると、2 回目の `TurnSpec.conversationId` が 1 回目の `started` の値（S1）。発言の頭が §3.3 の書式 |
| #19 | 一覧が §2 の `display` 6 種のどれかを返し、`your_turn` が先頭（S2）。§2 の移りの表の各行にテストが 1 つ在る（waiting_approval の間に投げる・result が来る台本を含み、pending が cancelled になる） |
| #19 | 同じプロジェクトの 2 つ目のターンは queued で、1 つ目が終わると始まる。生きたターンの在るセッションへの発言は 409。`~/.claude` の下のパスの登録は断る |
| #19 | `hang` の途中で core を捨てて同じ DB で起こし直すと interrupted になり、偽の `Scopes` の `stop` が呼ばれ、［続ける］で同じ `conversationId` のターンが出来る（S6）。`started` の前に止まった物は、元の `prompt` で新しい会話になる |
| #19 | `fingerprint` を変えた偽の基盤で `cache-check` が変わるセッションの数を返す（G3） |
| #20 | 許可が要る道具でカード（approvals + notices）が出来、allow の答えの後でだけ台本の allow の枝へ進む（S4） |
| #20 | 偽の時計を 15 分進めると expired・基盤に deny・notices の行は未処理のまま・audit に 1 行。答えと時間切れを同時に走らせても、勝つのは 1 つで、基盤に返る答えも 1 つ。2 度目の答えは 409 |
| #20 | `git push`・`git -C x push`・`git -c a=b commit`・`gh -R o/r pr merge`・`env X=1 git push`・`bash -c "git push"`・`echo x \| sh`・`$(git push)`・`\git push`・`git 'push'` は、`policy` に何を入れても（`bash_allow:["git"]` を DB に直に書いても）判定が「訊く」（S5） |
| #20 | `bash_allow` の `git`・`gh`・`gh pr`・`sudo`・`npm`・`*`・空と、`tools_allow` の `Bash`・`Edit`・`Write` は 422。`npm test` は保存でき、`npm test && git push` は訊く・`npm test && ls` は通る。`GIT_EXTERNAL_DIFF='sh ./x.sh' git diff`・`LD_PRELOAD=x ls`・`PATH=.:$PATH ls`・`env X=1 ls`・`X=1; ls`・`$(echo ls)`・`find .`・`git diff --output=x` は通らない（訊く） |
| #20 | §5.3 の表の各行に、当たる例と当たらない例のテストが在る（cwd の中の `.git/hooks/pre-commit` への Write・`.env` の Read・`cat ~/.ssh/x`・`find . -exec`・`rg --pre`・`gh api -X POST`・自分のポートへの `curl`・データ置き場の下の語は当たる。**リポジトリの中の普通のファイルは `self` に当たらない**）。危険の行は `danger=1` |
| #21 | 台本が「quota(rejected, 1 時間後) → error(quota)」だと quota_wait になり、notices は増えない（R2）。窓が 2 つ在れば quotas は 2 行で、`blockedUntil` は遅い方 |
| #21 | 時計を解ける時刻 + 60 秒まで進めると、同じ `conversationId` で origin=retry のターンが 1 つ始まる。2 件在れば 2 件目は 1 件目の終わりから 10 分後 |
| #21 | 3 回やり直しても上限なら failed で notices が 1 行。Event に時刻が無くても 10 分以内の rejected の行が在ればその時刻を使い、無ければ failed。24 時間より先・kind=unknown は最初から failed |
| #21 | ［やり直さない］・［止める］・待ちの間の発言で予約が消える。塞がっている間の新しいターンは queued のまま。DB を開き直しても予約が残る |
| #22 | notices に行が入ると Webhook へ 1 回だけ送る（種類・Server の名前・セッションの題・1 行 200 字まで）。同じ `dedupe_key` では 2 度送らない。running・queued・quota_wait への変化では送らない（T2） |
| #22 | 送り先が 500 を返す・繋がらないときも core は動き続け、`send_error` が残る。URL はログと例外の文に出ない |
| #22 | 偽の `probe` が「6 日後に切れる」を返すと、Server の名前つきの notices が 1 日（設定の時刻帯）に 1 行だけ出来る。8 日後なら出来ない（R3） |
| #23 | §4.2 の 25 本が表の段・要求・応答どおり（1 本につきテスト 1 つ以上）。全応答に `X-Server-Now` が在る |
| #23 | 待ち受けは `127.0.0.1` とソケット（0600）だけ。ヘッダが無い・違う要求は 403（V2）。ポートが塞がっていれば起動しない |
| #23 | ヘッダが正しくても Cookie が無ければ承認の答え（A18）は 403。合言葉で組にした後は通る。合言葉は 2 度使えず、10 分で切れ、5 回の誤りで捨てられる。DB にトークンの平文が無い |
| #23 | SSE を切って `Last-Event-ID` つきで繋ぎ直すと、続きの行だけが順に届く。1000 行を超えると `reset` |
| #24 | 一時のソケットに立てた Server に対して、§8 の副コマンドが通り、`--json` の出力が `JSON.parse` できる（V4） |
| #24 | `SAN_TURN` が在ると `approve` `deny` `answer` `project add\|set` `device *` は終了コード 3（Server に届く前に断る） |
| #24 | Server が居ないときは終了コード 1 と 1 行の理由。`read --follow` は SSE で続きの行を出し、切れたら続きから繋ぎ直す |
| #25 | `systemctl --user` で上げ、メインの PID を SIGTERM と SIGKILL のどちらで止めても 30 秒以内に上がり直し、一覧が元どおり（V1）。`ss -ltnp` に `0.0.0.0` が無い |
| #25 | 幅 390px の画面写しで、一覧・会話・承認（残り時間・危険の印と 2 段階）が崩れず、「仮」と出ている（V3）。取り直しの間に届いたイベントが上書きされない（§4.3） |
| #25 | 基盤の子を kill しても Server は動き続け、そのターンだけ failed になる（V5）。確認の後に試しの待ち受けを残さない |
### issue の直し
| issue | 直す所 |
|---|---|
| #16 | 作る表は「5 つ」でなく §1 の 11 表ぜんぶ（移行の番号が issue 同士でぶつからない）。`config.ts`・`paths.ts`・`tsconfig.json` もここ。控えの名前は時刻つき。「失敗したら元の版で上がる」は「DB が元の版のまま残り、元の版のコードで上がる」と読む |
| #17 | 型は `start`/`prompt` でなく `run`・`answer`・`cancel`。**型だけのファイル 2 つ（`runtime/types.ts`・`ports.ts`）を作る**。追記の「`is_error=true` の形」は偽の基盤でなく #18 の `classify` のテストの入力。`Clock` と偽の時計もここ |
| #18 | **最初の作業は §5.5 の 3 の実物の確認**（「実物は手で 1 回だけ」を「最初の確認 2〜3 ターン + 仕上げ 1 回」に）。`os/scope.ts` は `Scopes` の実装。core を import しない |
| #19 | notices（あなたの番の行）・`bus`・audit もここ。`Scopes`・`Gate`・`QuotaPolicy` は引数で受ける（#18 を待たない）。確認コマンドの入口は A20 と `san cache-check`（#23・#24） |
| #20 | 判定は §5.2 の読み方（文字列の一致でない）。状態を移すのは core で、#20 は `Gate` の実装 |
| #21 | 枠の鍵に window。ターンを作るのは core（`TurnControl`）。解ける時刻が無いときの順は §6 |
| #22 | 依存は #19 だけでよい（notices は #19 が作る）。#20 を待たずに並べられる |
| #23 | 依存に #18・#21・#22 を足す（`main.ts` の配線と、A3・A16 の応答に要る）。端末の Cookie は合言葉の URL（§7） |
| #24 | `device pair`・`cache-check`・`retry cancel`・`answer`・`ack` を足す |
| #25 | unit は `Restart=always`。「3 つの操作」の承認に、残り時間と危険の 2 段階を含める |

## 11. 未確認（オーナーが決める事は無い）
- 【未 → #18 の最初の確認】`PreToolUse` の呼び戻しが `disableAllHooks` の下でも走り、ask が allow の設定に勝つか（§5.5）。【未 → #18 の仕上げ】`disableAllHooks` の効き目／`AskUserQuestion` の答えの返し方／途中で止めた会話の resume
- 【確 → #38】設定ファイルの env: user・project の env は今の起こし方で子の Bash に入る／flag 層の `settings.env` が project の env に勝つ／project の `ANTHROPIC_BASE_URL`・`HTTPS_PROXY` は効き、§5.5 の 6 の表で戻すとサブスクのまま通る／worktree の中でも本体の根の `settings.local.json` の env が入る（m0-results.md「#38」。§5.5 の 6 は実測のとおり「戻す」で作った）
- 【確 → #43】MCP: 今の起こし方では cwd の `.mcp.json` の stdio のサーバーが確認なしで起き、`strictMcpConfig:true` で起きない／strict + user 範囲を渡し直すと stdio・http とも `connected`／claude.ai のコネクタは strict で消える／エージェント定義の frontmatter の `mcpServers` は未信頼のフォルダでは strict の有無によらず起きなかった（信頼済みのフォルダでは試していない）（m0-results.md「#43」。§5.7）
- 【未 → 当たった時】利用枠の上限の実際の形（`classify` は印が無ければ unknown に倒す）。【未 → #25】`tailscale serve` に 1 本足す操作に sudo が要るか／iOS Safari の実機
