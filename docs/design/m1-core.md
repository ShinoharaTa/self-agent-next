# M1 芯の詳細（台帳・状態・型・API・承認・置き場・分け方）
- 書いた日: 2026-12-15。issue #15。親は #3、実装は #16〜#25。上位は `architecture.md`（以下 arch）、実測は `docs/research/m0-results.md`（以下 m0）
- **何のために**: N100 の 1 台で「頼む → 承認 → 結果」を 1 周させる（#3）。そのために #16〜#25 を、設計の判断を含まない粒度にする
- 印: 【確】= 文書・m0・SDK の型（0.3.346）・この機械の出力で確かめた ／【推】= 見立て ／【未】= 確かめていない（確かめる場所を書く）。決めた事（理由 1 行）は各節の「決め」。依存は足さない: HTTP は `node:http`、SQLite は `node:sqlite`、テストは `node:test`。Agent SDK は #18 で `dependencies` に移す

## 1. 台帳（SQLite。11 表。全部を #16 の移行 `001-m1.sql` 1 本で作る）
共通: `STRICT`・`PRAGMA journal_mode=WAL`・`foreign_keys=ON`・`busy_timeout=5000`。時刻は UTC の ms（INTEGER）。JSON は TEXT。
id は TEXT で `<接頭辞><ms の 36 進 9 桁><乱数 36 進 8 桁>`（`[a-z0-9]` だけ。接頭辞: sv p s t a n d）。機械をまたいでも衝突しない（M3 でホームに写せる）。
M3 のために `server_id` を projects・sessions・approvals・quotas・notices・audit に持つ。turns・lines は session から辿る（本文はホームに上げない。arch §6.2）。
```
記法: 型の無い列は TEXT ／ int = INTEGER ／ ! = NOT NULL ／ PK = PRIMARY KEY ／ →x = REFERENCES x(id) ／ in(…) = CHECK(列 IN (…))
schema_migrations(version int PK, name !, applied_at int !)
servers(id PK, name !, created_at int !)                          -- M1 は自分の 1 行。初回の起動で作る
projects(id PK, server_id ! →servers, name !, path !, runtime ! DEFAULT 'claude', policy ! DEFAULT '{}', created_at int !,
  UNIQUE(server_id,name), UNIQUE(server_id,path))                 -- path は realpath 済みの絶対パス。policy は §5.2
sessions(id PK, server_id ! →servers, project_id ! →projects, runtime !, conversation_id, title !, model, effort, prompt_hash, status_at int !, created_at int !,
  status ! DEFAULT 'idle' in('idle','queued','running','waiting_approval','waiting_quota','failed','interrupted'))
  -- UNIQUE INDEX(server_id,runtime,conversation_id) WHERE conversation_id IS NOT NULL（arch §5.2-1）／INDEX(server_id,status)
turns(id PK, session_id ! →sessions, status ! in('queued','running','waiting_approval','quota_wait','done','failed','stopped','interrupted','retried'),
  origin ! in('owner','retry','system'), entry !, prompt !, retry_of →turns, attempt int ! DEFAULT 0, retry_due_at int,
  owner_boot, unit, error_kind, error_raw, usage, created_at int !, started_at int, ended_at int)   -- entry: 'web'|'cli'（M4 で 'discord'）
  -- INDEX(session_id,created_at)／INDEX(status)／UNIQUE INDEX(session_id) WHERE status IN ('queued','running','waiting_approval')
lines(seq int PK AUTOINCREMENT, session_id ! →sessions, turn_id →turns, kind ! in('user','assistant','tool','system'), body !, created_at int !)
  -- INDEX(session_id,seq)。追記だけ。user = 発言（ターンを作った時）／assistant = text／tool = tool の end／system = 停止・中断・枠待ち・承認の結果。body は {text}、tool だけ {call_id,name,summary,ok}
approvals(id PK, server_id ! →servers, session_id ! →sessions, turn_id ! →turns, request_id !, kind ! in('permission','question'),
  tool !, input !, summary !, rule !, danger int ! DEFAULT 0, status ! DEFAULT 'pending' in('pending','allowed','denied','expired','cancelled'),
  answer, expires_at int !, decided_at int, decided_via, device_id →devices, created_at int !)
  -- INDEX(status,expires_at)／INDEX(session_id)。rule = 当たった型の名前（§5.2）。decided_via: 'web'|'cli'|'timer'|'system'
quotas(server_id ! →servers, runtime !, account !, status ! in('allowed','warning','rejected'), window, resets_at int, seen_at int !, raw,
  PRIMARY KEY(server_id,runtime,account))                         -- account = 設定に書いた名前（メールは持たない）
notices(id PK, server_id ! →servers, kind ! in('approval','question','failed','interrupted','done','signin_expiry'),
  session_id →sessions, turn_id →turns, approval_id →approvals, dedupe_key ! UNIQUE, body !, due_at int, created_at int !,
  handled_at int, sent_at int, send_error)                        -- INDEX(handled_at,due_at,created_at)
devices(id PK, token_hash ! UNIQUE, label !, created_at int !, last_seen_at int, revoked_at int)
audit(seq int PK AUTOINCREMENT, server_id !, at int !, via !, device_id, action !, target !, detail ! DEFAULT '{}')   -- 追記だけ。INDEX(target)
```
- **あなたの番 = `notices` の `handled_at IS NULL` の行**。`dedupe_key` の UNIQUE で「同じ行で 2 度鳴らさない」（T2）を守る。鍵: `approval:<id>` / `turn:<id>:<done|failed|interrupted>` / `signin:<基盤>:<その日>`。決め: arch §3.2 は「表でなく導く見え方」だが、鳴らした記録（`sent_at`）と片付けた記録の置き場が要るので 1 表にする
- 片付く時: 承認は答えた時（時間切れは残り、［片付ける］で消える）／ done・failed・interrupted はそのセッションに次の発言・［続ける］を送った時か ［片付ける］／ signin_expiry は ［片付ける］
- 移行: `src/db/migrations/NNN-名前.sql` を番号順に、1 版 = 1 トランザクション。上げる前に `VACUUM INTO` で `ledger.sqlite.v<移行前の版 2 桁>.bak` を取る（新規 = 版 0 は取らない）。失敗したらロールバックして例外（DB は元の版のまま・控えは残る）。プロセスは終了コード 1 で止まり、元の版のコードならそのまま上がる
- M1 で作らない: 借りの表（`turns.owner_boot` で足りる）・イベントの連番の表（§4.3）・プロセス・worktree・タスク・Server のトークン・読み込んだ指示のハッシュ

## 2. 状態と移り方
**ターン（9 つ）**。書き手は `core/state.ts` の 1 関数だけ（ターンと `sessions.status` を同じトランザクションで書く）。

| 移り | 何で | 誰が |
|---|---|---|
| （無し）→ queued | 発言・［続ける］・やり直し。生きているターン（queued / running / waiting_approval）が在れば 409 | core/sessions・quota/retry |
| queued → running | 同じプロジェクト（= 同じ cwd）に running / waiting_approval が無い、かつ枠が塞がっていない（§6）。古い順。`owner_boot`・`unit`・`sessions.prompt_hash` を書く | core/queue（ターンの終わり・起動時・枠の解ける時刻に回す） |
| running → waiting_approval | `permission_request` / `question` で承認の行を作った | approvals/gate |
| waiting_approval → running | そのターンの pending が 0 になった（許可・拒否・時間切れ。拒否と時間切れは基盤に deny を返し、ターンは続く） | approvals/gate |
| running → done | `result`。`usage` を残し、notices に done | core |
| running → quota_wait | `error(kind=quota)` で、§6 の「自動」の条件に合う | quota/retry |
| running → failed | 上以外の `error`・反復が投げた・終わりの Event 無しで終わった。`error_kind`・`error_raw` を残し、notices に failed | core |
| queued / running / waiting_approval → stopped | ［止める］。`cancel` → scope を止める。終了コード 143・`error(kind=stopped)` は失敗にしない。pending の承認は cancelled | core/sessions |
| quota_wait → retried | やり直しを放った（新しいターン: origin=retry・`retry_of`・`attempt+1`） | quota/retry |
| quota_wait → stopped | ［やり直さない］、または待ちの間にオーナーが発言した（その発言が新しいターンになる） | quota/retry・core/sessions |
| running / waiting_approval → interrupted | **起動時**: `owner_boot` が今の起動の id と違う。pending の承認は expired（via=system）。`san-<自分の server_id>-*.scope` を全部止める。notices に interrupted。自動では続けない（S6） | core/recover |

- `started` の `conversationId` を `sessions.conversation_id` に書く。queued と quota_wait は再起動をまたいで残る。［続ける］は interrupted / failed / stopped のセッションに、決まった文の発言で新しいターンを作る（同じ `conversation_id` を resume）
- `sessions.status` は最後のターンの写し: 無し・done・stopped・retried → idle ／ queued → queued ／ running → running ／ waiting_approval → waiting_approval ／ quota_wait → waiting_quota ／ failed → failed ／ interrupted → interrupted

**画面の状態（6 種。S2）**は API が `display` と `detail` で返す（クライアントは導かない）。上から順に当てる。

| display | 条件 | detail |
|---|---|---|
| `your_turn` あなたの番 | そのセッションに未処理の notices が在る | `approval` `question` `expired` `failed` `interrupted` `done` |
| `running` 実行中 | status = running / queued | `running` `queued`（順番待ち） |
| `quota_wait` 利用枠待ち | status = waiting_quota | `retry_due_at`（HH:MM ごろ再開） |
| `failed` 失敗 | status = failed / interrupted（知らせを片付けた後） | `failed` `interrupted`（中断） |
| `idle` 待機 | status = idle | — |
| `offline` オフライン | M1 では出さない（値だけ決める。M3） | — |

## 3. `Runtime` と `Event`（`src/runtime/types.ts`）
決め: arch §2.1 の `start` + `prompt` は `run` 1 つに畳む（作業セッションはターンごとに起こすので、持ち手を持ち回らない。右腕は別プロセスで、この口を使わない）。許可と質問は Event で出し、答えは `answer()` で返す（流れが 1 本なので、偽の台本が 1 列で書け、記録もそのまま取れる）。
```ts
export type RuntimeId = "claude" | "codex" | "agy" | "fake";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type ErrorKind = "quota" | "auth" | "stopped" | "crashed" | "runtime" | "unknown";
export type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; modelCalls: number; durationMs: number };
export type Question = { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] };
export type Probe = { signedIn: boolean; expiresAt: number | null; version: string | null; detail: string | null };
export type TurnSpec = {
  turnId: string; sessionId: string; cwd: string; model: string | null; effort: Effort | null;
  conversationId: string | null;   // 在れば再開
  prompt: string;                  // 頭に「[日時・出どころ・入口]」を付け終えた文
  env: Record<string, string>;     // Server が足す印（SAN_TURN）
  unit: string;                    // 入れ物の名前（§8）
  forceAsk?: (tool: string, input: Record<string, unknown>) => boolean;  // true の物は、基盤の側の設定で通る物でも必ず permission_request にする
};
export type Event =
  | { type: "started"; conversationId: string }
  | { type: "text"; text: string }                                         // 返事の文（メッセージ単位。M1 は 1 字ずつは流さない）
  | { type: "tool"; callId: string; name: string; summary: string; phase: "start" | "end"; ok?: boolean }
  | { type: "permission_request"; requestId: string; tool: string; input: Record<string, unknown>; title?: string; blockedPath?: string }
  | { type: "question"; requestId: string; questions: Question[] }
  | { type: "quota"; status: "allowed" | "warning" | "rejected"; window: string | null; resetsAt: number | null; raw: unknown }  // resetsAt は ms
  | { type: "result"; conversationId: string; usage: Usage }
  | { type: "error"; kind: ErrorKind; message: string; raw: unknown };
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
- **Claude の対応**【確: 型】: `system/init` → started ／ assistant の text → text ／ tool_use・tool_result → tool ／ `canUseTool` → permission_request（道具が `AskUserQuestion` なら question。答えは `updatedInput.answers`【確: sdk-tools の型。通るかは【未: #18 の実物の確認】】）／ `rate_limit_event` → quota（`resetsAt` 秒 → ms）／ result → result か error
- **Claude の枠の見分け**（`classify.ts`。純関数）: result が `is_error=true` で、そのターンに (a) `rate_limit_event` の `status=rejected` (b) assistant の `error=rate_limit` (c) `terminal_reason` が `blocking_limit` `five_hour_line_reached` `rapid_refill_breaker` のどれかが在れば kind=quota。印が無ければ kind=unknown で生の形を `raw` に入れる。`subtype` では見ない。実際の形は【未】
- **Claude の起こし方**: `permissionMode:"default"` 固定・`settings:{disableAllHooks:true}`・`systemPrompt:{type:"preset",preset:"claude_code",append:<固定の文>}`・`settingSources` は渡さない（D9）・`spawnClaudeCodeProcess` で scope に入れる・`forceAsk` は `hooks.PreToolUse` の呼び戻しで `permissionDecision:"ask"` を返す（§5.3）
- **偽の基盤の台本**（`src/runtime/fake.ts`）。正規化した後の Event を返す。SDK の生の形（`subtype=success`・`is_error=true` など）は `classify.ts` のテストの入力に置く
```ts
export type FakeStep =
  | { emit: Event }
  | { waitAnswer: string; allow: FakeStep[]; deny: FakeStep[] }   // requestId の答えを待って枝を選ぶ
  | { sleep: number }                                            // 偽の時計で ms 進むまで待つ
  | { hang: true }                                               // cancel されるまで止まる（cancel で error(kind=stopped)）
  | { throw: string };                                           // 反復が投げる（途中で落ちる）
export type FakeScript = { probe?: Probe; turns: FakeStep[][] };  // n 回目の run が turns[n] を使う。足りなければ最後を繰り返す
```

## 4. API（`/api`。JSON。振る舞いの台帳を兼ねる）
### 4.1 待ち受けと段
| | TCP `127.0.0.1:8810` | Unix ソケット（0600） |
|---|---|---|
| 相手 | ブラウザ（`tailscale serve` 越し） | 同じ機械の CLI |
| 段 0 | `GET /api/health` だけ | 同じ |
| 段 1（読む・頼む・止める） | `Tailscale-User-Login` が設定の `owner_login` と一致（無い・違う・設定が空 → 403） | 繋げた時点で満たす |
| 段 2（承認・許可の組・端末） | 段 1 + 端末の Cookie（無い・失効 → 403 `device_required`） | 繋げた時点で満たす（印の在る所からは CLI が断る。§5.3） |
| ほか | `Host` が `public_origin` か `127.0.0.1:8810` 以外 → 403。書き込みは `Origin` 一致と `Content-Type: application/json` を必須 | 静的ファイルは出さない。`via='cli'` で記録 |
### 4.2 一覧（25 本）
| 番号 | メソッド・パス | 段 | 要求 → 応答 |
|---|---|---|---|
| A1 | GET `/api/health` | 0 | → `{ok}` |
| A2 | GET `/api/me` | 1 | → `{level:1\|2, device?:{id,label}}` |
| A3 | GET `/api/status` | 1 | → `{server:{id,name,version,boot_at}, quotas:[{runtime,account,status,window,resets_at,seen_at}], signin:[{runtime,signed_in,expires_at}], counts:{inbox,running,queued,quota_wait}}`（最初の画面の上の 1 行） |
| A4 | GET `/api/inbox` | 1 | → `{waiting:[Notice], info:[Notice]}`。waiting = approval・question・failed・interrupted、info = done・signin_expiry。各組は `due_at` の近い順（無い物は後）→ 古い順。Notice = `{id,kind,session:{id,title,project,runtime,server},approval?,body,due_at,created_at}`。留め具の「ほかに N」は、開いているセッションの分を除いてクライアントが数える |
| A5 | POST `/api/notices/:id/ack` | 1 | → 204（片付ける。pending の承認の行は 409） |
| A6 | GET `/api/projects` | 1 | → `[Project]` = `{id,name,path,runtime,policy}` |
| A7 | POST `/api/projects` | 2 | `{name,path,policy?}` → Project。422: 絶対パスでない・無い・`~/.claude` の下・Server の置き場の下・`/`・`$HOME` そのもの |
| A8 | PATCH `/api/projects/:id` | 2 | `{name?,policy?}` → Project。422: 必ず訊く型に当たる通し方（§5.3） |
| A9 | GET `/api/sessions?project=&display=` | 1 | → `[Session]` = `{id,title,project,runtime,server,status,display,detail,status_at,last_line,pending_approvals,retry_due_at?,caps}`。あなたの番が先頭 |
| A10 | POST `/api/sessions` | 1 | `{project_id,title?,model?,effort?,text?}` → `{session,turn?}`。モデルと effort は後から変えられない |
| A11 | GET `/api/sessions/:id` | 1 | → `{session, approvals:[pending], turn?:{id,status,attempt,retry_due_at,error_kind,usage}}` |
| A12 | GET `/api/sessions/:id/lines?after=&before=&limit=` | 1 | → `{lines:[{seq,turn_id,kind,body,created_at}], more}`（既定 100・上限 500） |
| A13 | POST `/api/sessions/:id/messages` | 1 | `{text}` → `{turn}`。409 `turn_active`。waiting_quota のときは受けて、待ちを取り消す |
| A14 | POST `/api/sessions/:id/stop` | 1 | → `{session}`。動いていなければ 409 |
| A15 | POST `/api/sessions/:id/continue` | 1 | → `{turn}`。interrupted・failed・stopped 以外は 409 `not_resumable` |
| A16 | POST `/api/sessions/:id/cancel-retry` | 1 | → `{session}`（［やり直さない］） |
| A17 | GET `/api/approvals/:id` | 1 | → Approval = `{id,kind,session_id,tool,summary,input,questions?,rule,danger,status,expires_at,decided_at,decided_via}` |
| A18 | POST `/api/approvals/:id/decision` | 2 | `{behavior:"allow"\|"deny", confirm?:true, answers?, message?}` → Approval。409 `already_decided`（時間切れの後を含む）・409 `confirm_required`（`danger` で allow なのに `confirm` が無い） |
| A19 | GET `/api/events` | 1 | SSE（§4.3） |
| A20 | GET `/api/cache-check` | 1 | → `{total,changed,sessions:[{id,title}]}`（G3。今の版で `prompt_hash` が変わるセッション） |
| A21 | POST `/api/devices/pair` | 1 | `{code,label}` → 204 + `Set-Cookie`。違う・切れた → 403（5 回で合言葉を捨てる） |
| A22 | GET `/api/devices` | 2 | → `[{id,label,created_at,last_seen_at,current}]` |
| A23 | DELETE `/api/devices/:id` | 2 | → 204 |
| A24 | POST `/api/devices/pair-code` | ソケットだけ | → `{code,url,expires_at}`（10 分・1 回限り。メモリにだけ持つ） |
| A25 | GET `/`・`/assets/*` | 1 | 仮の Web の静的ファイル（TCP だけ。`Content-Security-Policy: default-src 'self'`） |

- 誤りは `{error:{code,message}}`。全応答に `server_now`（ms。残り時間を実時間で減らす元）
### 4.3 SSE（`GET /api/events`。全セッション分を 1 本で）
- イベント: `hello` `{server_id,boot_id,line_seq}`（繋いだ直後に 1 回）／`line`（lines の 1 行。**`id:` = seq**。ほかのイベントに `id:` は付けない）／`session`（Session。状態が変わった）／`approval`（Approval。出来た・答えた・時間切れ）／`notice` `{id,kind,session_id,handled}`／`quota`（quotas の 1 行）／`reset` `{}`
- 25 秒ごとに `: ping`。**繋ぎ直し**: `Last-Event-ID`（= 最後に受けた行の seq）より後の行を、古い順に 1000 行まで出し直す。超えたら `reset`
- 状態（session・approval・notice・quota）は出し直さない。クライアントは `hello` のたびに A3・A4・A9 を取り直す。決め: 状態は台帳から引き直せば足り、連番の表を M1 に足さない。M3 の「連番つきで上げる」は M3 で足す

## 5. 承認
### 5.1 判定の順（`src/approvals/rules.ts`。先に当たった物で決まる）
(1) **必ず訊く型**（コードの定数）→ 訊く。`danger` の印もここで付く → (2) 許可の組（プロジェクトの `policy`）→ 通す → (3) **通す型**（コードの定数）→ 通す → (4) どれにも当たらない → 訊く。
Bash の見方: 必ず訊く型は **命令の文字列の全体から探す**（`bash -c`・`$( )`・`xargs` で包んでも当たる）。通す側は、`;` `&&` `||` `|` `&` 改行で切った **全部の区切りが** 通す接頭辞に当たり、かつ `$(`・バッククォート・`eval`・`sh -c`・`bash -c`・`xargs`・`<(`・`/dev/null` 以外へのリダイレクトを含まないときだけ通す。柵ではなく鳴子（arch §8.2）。
### 5.2 最初の表
| 型 | 当たる物 | 危険（2 段階） |
|---|---|---|
| 必ず訊く `vcs` | `git commit`・`git push`・`gh pr merge`・`gh pr create` | `git push` に `--force` `-f` `--force-with-lease` `--delete` `--mirror` `+<ref>` |
| 必ず訊く `deploy` | `gh workflow run`・`gh release create`・`npm publish`・`docker push`・任意の命令の副コマンド `deploy`・`tailscale serve\|funnel\|up\|down\|set`・名前に `deploy` `merge` `push` `publish` `delete` `destroy` `rollback` `restart` `stop` を含む `mcp__*` の道具 | `gh repo delete` |
| 必ず訊く `priv` | `sudo`・`pkill`・`killall`・`pgrep -f`・`systemctl`／`loginctl` の `stop` `restart` `disable` `kill` `mask` `edit` | `sudo` |
| 必ず訊く `listen` | `0.0.0.0`・`[::]`・値が `127.0.0.1` `localhost` でない `--host` | — |
| 必ず訊く `outside` | Edit・Write・NotebookEdit の先（realpath）が cwd と `/tmp` の外。Bash の書き込み系（`rm` `mv` `cp` `tee` `ln` `chmod` `chown` `mkdir` `touch` `dd` `truncate` `install`・`>` `>>`）で、`/` `~` `..` で始まる語の先が cwd と `/tmp` の外 | — |
| 必ず訊く `self` | Server の置き場（データ・設定・ソケットのパス、`self-agent-next` を含むパス）・`san approve\|deny\|answer\|project\|device`・`~/.claude` の下への書き込み | — |
| 必ず訊く `destroy` | `rm` の再帰（`-r` `-R` `--recursive`。`-rf` などの束ねた形も）・`git reset --hard`・`git clean -f`・`find … -delete`・SQL の `DROP` `TRUNCATE` | 全部 |
| 通す `read` | Read・Glob・Grep・LSP・TodoWrite・Task*・ToolSearch・WebSearch・Agent・EnterPlanMode・ExitPlanMode | — |
| 通す `edit` | Edit・Write・NotebookEdit の先が cwd の中（`policy.edit_in_cwd` が false なら訊く） | — |
| 通す `bash-read` | `ls` `cat` `head` `tail` `wc` `grep` `rg` `pwd` `which` `stat` `du` `df` `date`・`git status\|diff\|log\|show\|rev-parse\|ls-files`・`gh pr view\|list\|diff\|checks`・`gh issue view\|list` | — |
| 許可の組 | `policy = {edit_in_cwd?:boolean, bash_allow?:string[], tools_allow?:string[]}`。`bash_allow` は接頭辞（例 `npm test`）、`tools_allow` は道具の名前そのまま（例 `WebFetch`） | — |
| 危険の基準 | 戻せない消去か上書き（履歴の書き換え・再帰の削除・リポジトリや表の削除）と `sudo`。危険は必ず訊く型の部分集合。カードに `danger:true` が付き、許可には `confirm:true` が要る（Server が守る。2 段目のボタンの位置は画面の決まり。#26）。 | — |
### 5.3 必ず訊く型を外せなくする守り（S5）
1. 表はコードの定数。設定ファイル・DB・API から読まない。判定は必ず訊く型が先なので、`policy` に何を書いても通らない
2. `policy` の保存（A7・A8）で、`bash_allow`・`tools_allow` の各項目そのものが必ず訊く型に当たれば 422（空文字・`*` も 422）
3. **基盤の側の設定で先に通ってしまう道を塞ぐ**: Claude Code の allow の規則に当たる呼び出しは `canUseTool` に来ない【推: 型の `allowedTools` の説明】。この機械の user の設定には、必ず訊く型に当たる allow が 1 件在る【確: 2026-12-15 に見た】。`TurnSpec.forceAsk` に §5.1 の 1 を渡し、アダプタが `PreToolUse` の呼び戻しで ask に倒す【未: #18 の実物の確認で、一時リポジトリの `.claude/settings.local.json` に `Bash(git commit:*)` を許した上で `git commit --allow-empty` を頼み、カードが出る事を見る。出なければ `settings.permissions.ask` に同じ接頭辞を渡す形を試し、それも駄目なら設計に戻す】
4. 自分で自分を承認しない: 子の環境に `SAN_TURN=<turn_id>` を置く。CLI は `SAN_TURN` が在ると `approve` `deny` `answer` `project add|set` `device *` を終了コード 3 で断る。命令の側も `self` の型で必ず訊く
### 5.4 窓口の流れと時間切れ
- `permission_request` → 判定（Claude Code が自分の規則で通した物は来ない。来た物と `forceAsk` で倒した物だけを見る）。通す → その場で `answer(allow)`（行は作らない。lines に道具の行だけ残る）。訊く → approvals の行 + notices の行（鳴る）+ SSE
- 時間切れは **Server のタイマー**: `expires_at = 作った時刻 + approval_timeout_min`（既定 15。設定で 1〜20。20 分までは待てる【確: m0】）。切れたら `expired`・`decided_via='timer'`・基盤に deny（「時間切れで拒否」）・audit。notices の行は残り、鳴らし直さない。起動時にも切れた行を掃く
- 質問は同じ行（kind=question）。答えは `answers` で返し、lines に「オーナーの答え」として残す。時間切れは deny
- 答え・拒否・時間切れ・取り消しは全部 audit に残す（`via`・`device_id`）。同じ行への 2 度目の答えは 409

## 6. 枠待ちとやり直し（#21。数値は arch §2.3・#21 の追記・今の self-agent の #483 の決定のまま）
- 枠の行は `quota` の Event のたびに upsert（毎ターン 1 回来る【確: m0】。`seen_at` が進む）。account は設定の `accounts.<基盤>`
- **塞がっている** = `status='rejected'` かつ `resets_at` が在り、今 < `resets_at`。その間、その基盤の queued は始めない（解ける時刻にタイマーで queue を回す）。別の基盤へ付け替えない
- `error(kind=quota)` のとき、**自動**にする条件: 解ける時刻が在る・今 − 10 分 ≤ 解ける時刻 ≤ 今 + 24 時間・`attempt < 3`。合えば quota_wait で `retry_due_at = max(解ける時刻 + 60 秒, 今 + 5 分)`。鳴らさない・notices も作らない
- 合わない（時刻が無い・24 時間より先・3 回やり直してもまた上限）→ failed（`error_kind='quota'`）で、あなたの番に出る。kind=unknown も failed（生の形を `error_raw` に残し、自動でやり直さない）
- 放つのは **古い順に 1 件**（`created_at`）。前のやり直しのターンが **終わってから 10 分** は次を放たない。やり直しは同じ会話を resume し、決まった文（「利用枠が解けました。止まった所から続けてください」）を origin=retry で送る（同じ発言の送り直しはしない）。取り消し: ［やり直さない］・待ちの間のオーナーの発言・［止める］。予約は台帳（`turns.retry_due_at`）に在り、再起動をまたぐ。全体を止める設定は足さない

## 7. 認証（#23）
- **ヘッダ**: `Tailscale-User-Login` を設定の `owner_login` と比べる（大文字小文字は無視）。値はログ・audit・DB に書かない。`127.0.0.1` に直に繋げば偽れるので、これだけで通すのは段 1 まで
- **端末の Cookie の発行**: SSH 先で `san device pair` → 合言葉つきの URL（`<public_origin>/#pair=<code>`）が出る → その端末のブラウザで開くと A21 を呼び、`Set-Cookie: san_device=<乱数 32 バイトの base64url>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=34560000`。決め: 最初の訪問で黙って発行しない（ヘッダを偽れる所から Cookie も取れてしまい、段 2 の意味が無くなる）。端末ごとに 1 回の手間で済む
- **保管**: DB には SHA-256 の 16 進だけ（`devices.token_hash`）。照合は `timingSafeEqual`。失効は `revoked_at`。`last_seen_at` は 1 時間に 1 回だけ更新
- 段 2 が要る操作: 承認の答え（A18）・プロジェクトの登録と許可の組（A7・A8）・端末の一覧と失効（A22・A23）。設定ファイルは API から書かない。限界: 同じ uid のプロセスはソケットも DB も触れる。事故の防止で、悪意の防止ではない（arch §8.2）

## 8. 置き場と名前
| 物 | 値 |
|---|---|
| データ | `${XDG_DATA_HOME:-~/.local/share}/self-agent-next/ledger.sqlite`（控えは同じ場所）。`SAN_DATA_DIR` で差し替え（テスト・M3 の 2 台目） |
| 設定 | `${XDG_CONFIG_HOME:-~/.config}/self-agent-next/config.json`（0600）。`SAN_CONFIG` で差し替え |
| ソケット | `$XDG_RUNTIME_DIR/self-agent-next/api.sock`（フォルダ 0700・ソケット 0600） |
| 断る場所 | データ・設定の先が `~/.claude` の下なら起動しない。プロジェクトの登録も断る（A7） |
| ポート | `127.0.0.1:8810`（今の待ち受けに無い【確: `ss -ltn`】）。起動の前に衝突を確かめ、在れば終了コード 1 |
| 外から | `tailscale serve --bg --https=9445 http://127.0.0.1:8810`（オーナーが実行。9443・9444・8444 は使用中【確】。書き方は【推: #25 で確かめる】） |
| unit | `self-agent-next.service`（`Restart=on-failure`・`RestartSec=5`・`MemoryMax=1G`・`CPUQuota=200%`・`StartLimitBurst=5`） |
| scope | `san-<server_id>-<turn_id>.scope`（`MemoryMax`・`TasksMax` は設定）。ターンの終わりにも必ず止める |
| コマンド | `san`（`bin/san` を `~/.local/bin/san` に symlink） |
| 子の環境（R4） | 名前が `ANTHROPIC_` `CLAUDE_CODE_` `CODEX_` `OPENAI_` で始まる物と `CLAUDECODE` `GEMINI_API_KEY` `GOOGLE_API_KEY` を落とし、`SAN_TURN` を足す【確: m0 と同じ落とし方で `apiKeySource=none`】。 |
| 設定の項目（#16 が全部を一度に作る。後の issue は足さない） | `server_name`（文字列・必須）／`port`（8810）／`owner_login`（文字列。空なら TCP は全部 403）／`public_origin`（`https://…:9445`）／`approval_timeout_min`（15）／`accounts`（`{"claude":"main"}`）／`webhook_url`（Discord の Webhook の形 `{content}` で POST。空なら送らない。ログに出さない）／`claude`（`{"disable_hooks":true,"model":null,"effort":null}`）／`scope`（`{"memory_max":"2G","tasks_max":256}`）。知らない鍵は起動時にエラー。 |
| CLI の副コマンド（全部 `--json` 可。終了コード: 0 成功・1 失敗・2 使い方・3 印の在る所からの拒否） | `serve`／`status`／`inbox`／`ack <notice>`／`project list\|add <name> <path>\|set <name> --policy <json>`／`session list\|new <project> [-m 文]\|show <id>`／`send <session> <文>`／`read <session> [--follow]`／`stop <session>`／`continue <session>`／`retry cancel <session>`／`approve <id> [--danger]`／`deny <id> [-m 理由]`／`answer <id> <答え…>`／`device pair\|list\|revoke <id>`／`cache-check` |

## 9. ソースの構成（1 ファイル = 1 issue。同じファイルを 2 つの issue が作らない）
| issue | 作るファイル（`src/` の下） | テスト（`test/` の下。src と同じ形で `<名前>.test.ts`） |
|---|---|---|
| #16 | `config.ts` `paths.ts` `lib/id.ts` `db/open.ts` `db/migrate.ts` `db/migrations/001-m1.sql`。`tsconfig.json` の include に `src` を足す | `config` `paths` `db/migrate`、`helpers/tmp-db.ts`（`/dev/shm` に一時 DB。無ければ `os.tmpdir()`） |
| #17 | `lib/clock.ts` `runtime/types.ts` `runtime/fake.ts` | `runtime/fake`、`helpers/fake-clock.ts` |
| #18 | `runtime/claude/adapter.ts` `classify.ts` `env.ts` `probe.ts`、`os/scope.ts`。`package.json`（SDK を dependencies へ） | `runtime/claude/*`（SDK の `query` と `spawn` を差し替える）、`os/scope` |
| #19 | `core/store.ts` `state.ts` `sessions.ts` `queue.ts` `recover.ts` `notices.ts` `bus.ts` `fingerprint.ts` `audit.ts` `ports.ts` | `core/*`、`helpers/harness.ts`（一時 DB + 偽の基盤 + 偽の時計で core を組む） |
| #20 | `approvals/rules.ts` `policy.ts` `gate.ts` | `approvals/*` |
| #21 | `quota/state.ts` `quota/retry.ts` | `quota/*` |
| #22 | `notify/webhook.ts` `notify/signin.ts` | `notify/*` |
| #23 | `main.ts`（配線は此処だけ）`http/server.ts` `auth.ts` `routes.ts` `sse.ts` `static.ts` | `http/*`（一時のソケットと空きポートで実際に待ち受ける） |
| #24 | `cli/san.ts` `cli/client.ts` `cli/commands/*.ts`、`bin/san` | `cli/*` |
| #25 | `web/index.html` `web/app.js` `web/app.css`、`deploy/self-agent-next.service` `deploy/install.md` | `ui-check` の手順（画面写し）。unit は手順どおりの実物の確認 |
- 繋ぎ目は `core/ports.ts`（#19）: `Gate`（許可の要求を受けて答えを返す。既定は全部拒否）と `QuotaPolicy`（quota の error を受けて「待つ / 失敗」を返す。既定は失敗）。#20・#21 はその実装を出し、#22 は `bus` の `notice.created` を聞く。**`main.ts` を触るのは #23 だけ**
- OS に依る所は `os/scope.ts` だけ（arch §10）。他から `systemd-run`・`systemctl`・`/proc` を呼ばない。時計は `Clock`（`now()`・`setTimeout()`）を引数で渡す。`Date.now()` と素の `setTimeout` を core・approvals・quota・notify で直に呼ばない
- 依存（`[ ]` の中は並べて進められる）: `#15 → [#16 | #17] → [#18 | #19] → [#20 | #21 | #22] → #23 → [#24 | #25]`。#19 は #16・#17 の後、#18 は #17 の後（#23 までに在ればよい）

## 10. issue ごとの受け入れ条件（全部、偽の基盤・偽の時計・一時 DB で。実物を呼ぶのは #18 と #25 の手の確認だけ）
| issue | 条件 |
|---|---|
| #16 | 新しい DB を開くと 11 表が在り、`schema_migrations` が 1 行。もう一度開いても変わらない |
| #16 | テスト用の移行を 1 つ足して開くと、`.v01.bak` が 1 つ増え、中身は移行前の版 |
| #16 | 失敗する移行では例外になり、版・行・表が元のまま（G5） |
| #16 | 設定の知らない鍵・`~/.claude` の下の置き場はエラー。`conversation_id` の重複と、1 セッションに生きたターン 2 つは制約で弾かれる |
| #17 | 台本 7 種（文・道具・許可 → 許可 / 拒否の枝・質問・枠の上限・失敗・途中で投げる）が、書いた順の Event で返る |
| #17 | `hang` の途中で `cancel` すると `error(kind=stopped)` で終わる。`sleep` は偽の時計を進めた時だけ先へ行く |
| #17 | テストの全件が、ネットワークとサインイン無しで通る（G6。`node:` と自分のファイル以外を import しない） |
| #18 | 親の環境に `ANTHROPIC_API_KEY` 等を置いても、差し替えた spawn が受ける env に入らず、`SAN_TURN` が入る（R4） |
| #18 | 差し替えた `query` の流れ（init・assistant・`rate_limit_event`・result）が §3 の Event になる。`resetsAt` は ms。`classify` は §3 の 3 つの印で quota、印の無い `is_error` は unknown + raw。`probe` は `Sign-in ends: between A and B` の早い方を `expiresAt` にする |
| #18 | spawn の引数が `systemd-run --user --scope --unit=san-…` で始まり、成功・失敗・取り消しのどの終わりでも scope の停止が 1 回呼ばれる。終了コード 143 は `error(kind=stopped)`（G1）。`fingerprint` は同じ入力で同じ値、モデル・effort・追記の文のどれかが変わると変わる |
| #18 | 手の確認 1 回（R1）: API キー無しで 1 ターン通り usage が残る／hooks が走らない／止めた後に子孫が残らない／途中で止めた会話を resume できる／§5.3 の 3 の確認／質問の答えが通る |
| #19 | 登録済みのプロジェクトでセッションを作り 2 回発言すると、2 回目の `TurnSpec.conversationId` が 1 回目の `started` の値（S1） |
| #19 | 一覧が §2 の `display` 6 種のどれかを返し、`your_turn` が先頭（S2）。§2 の移りの表の各行にテストが 1 つ在る |
| #19 | 同じプロジェクトの 2 つ目のターンは queued で、1 つ目が終わると始まる。生きたターンの在るセッションへの発言は 409。`~/.claude` の下のパスの登録は断る |
| #19 | `hang` の途中で core を捨てて同じ DB で起こし直すと interrupted になり、［続ける］で同じ `conversationId` のターンが出来る（S6） |
| #19 | `fingerprint` を変えた偽の基盤で `cache-check` が変わるセッションの数を返す（G3） |
| #20 | 許可が要る道具でカード（approvals + notices）が出来、allow の答えの後でだけ台本の allow の枝へ進む（S4） |
| #20 | 偽の時計を 15 分進めると expired・基盤に deny・notices の行は未処理のまま・audit に 1 行 |
| #20 | `git push` を含む命令は、`policy` に何を入れても（DB に直に書いても）判定が「訊く」。そういう `policy` の保存は 422（S5） |
| #20 | §5.2 の表の各行に、当たる例と当たらない例のテストが在る（`bash -c "git push"`・`rm -rf`・cwd の外の Write・`0.0.0.0` を含む）。危険の行は `danger=1` |
| #21 | 台本が「quota(rejected, 1 時間後) → error(quota)」だと waiting_quota になり、notices は増えない（R2） |
| #21 | 時計を解ける時刻 + 60 秒まで進めると、同じ `conversationId` で origin=retry のターンが 1 つ始まる。2 件在れば 2 件目は 1 件目の終わりから 10 分後 |
| #21 | 3 回やり直しても上限なら failed で notices が 1 行。解ける時刻が無い・24 時間より先・kind=unknown は最初から failed |
| #21 | ［やり直さない］と待ちの間の発言で予約が消える。塞がっている間の新しいターンは queued のまま。DB を開き直しても予約が残る |
| #22 | notices に行が入ると Webhook へ 1 回だけ送る（種類・Server の名前・セッションの題・1 行 200 字まで）。同じ `dedupe_key` では 2 度送らない。running・queued・waiting_quota への変化では送らない（T2） |
| #22 | 送り先が 500 を返す・繋がらないときも core は動き続け、`send_error` が残る。URL はログと例外の文に出ない |
| #22 | 偽の `probe` が「6 日後に切れる」を返すと、Server の名前つきの notices が 1 日に 1 行だけ出来る。8 日後なら出来ない（R3） |
| #23 | §4.2 の 25 本が表の段・要求・応答どおり（1 本につきテスト 1 つ以上） |
| #23 | 待ち受けは `127.0.0.1` とソケット（0600）だけ。ヘッダが無い・違う要求は 403（V2）。ポートが塞がっていれば起動しない |
| #23 | ヘッダが正しくても Cookie が無ければ承認の答え（A18）は 403。合言葉で組にした後は通る。DB にトークンの平文が無い |
| #23 | SSE を切って `Last-Event-ID` つきで繋ぎ直すと、続きの行だけが順に届く。1000 行を超えると `reset` |
| #24 | 一時のソケットに立てた Server に対して、§8 の副コマンドが通り、`--json` の出力が `JSON.parse` できる（V4） |
| #24 | `SAN_TURN` が在ると `approve` `deny` `answer` `project add\|set` `device *` は終了コード 3（Server に届く前に断る） |
| #24 | Server が居ないときは終了コード 1 と 1 行の理由。`read --follow` は SSE で続きの行を出し、切れたら続きから繋ぎ直す |
| #25 | `systemctl --user` で上げ、メインの PID を kill すると 30 秒以内に上がり直し、一覧が元どおり（V1）。`ss -ltnp` に `0.0.0.0` が無い |
| #25 | 幅 390px の画面写しで、一覧・会話・承認（残り時間・危険の印と 2 段階）が崩れず、「仮」と出ている（V3） |
| #25 | 基盤の子を kill しても Server は動き続け、そのターンだけ failed になる（V5）。確認の後に試しの待ち受けを残さない |
### issue の直し
| issue | 直す所 |
|---|---|
| #16 | 作る表は「5 つ」でなく §1 の 11 表ぜんぶ（移行の番号が issue 同士でぶつからない）。`config.ts`・`paths.ts`・`tsconfig.json` もここ。「失敗したら元の版で上がる」は「DB が元の版のまま残り、元の版のコードで上がる」と読む |
| #17 | 型は `start`/`prompt` でなく `run`・`answer`・`cancel`（§3）。追記の「`is_error=true` の形」は偽の基盤でなく #18 の `classify` のテストの入力。`Clock` と偽の時計もここ |
| #18 | `forceAsk`（§5.3 の 3）と質問の答えを、手の確認に足す。`os/scope.ts` もここ |
| #19 | notices（あなたの番の行）・`bus`・audit・`ports.ts` もここ。確認コマンドの入口は A20 と `san cache-check`（#23・#24） |
| #22 | 依存は #19 だけでよい（notices は #19 が作る）。#20 を待たずに並べられる |
| #23 | 依存に #18・#21・#22 を足す（`main.ts` の配線と、A3・A16 の応答に要る）。端末の Cookie は「最初の訪問で発行」でなく合言葉（§7） |
| #24 | `device pair`・`cache-check`・`retry cancel`・`answer`・`ack` を足す |
| #25 | 「3 つの操作」の承認に、残り時間と危険の 2 段階を含める |

## 11. 未確認と未決
- 【未 → #18 の手の確認】`disableAllHooks` の効き目／`PreToolUse` の呼び戻しが `disableAllHooks` の下でも動き、allow の規則より先に ask に倒せるか／`AskUserQuestion` の答えの返し方／途中で止めた会話の resume
- 【未 → 当たった時】利用枠の上限の実際の形（`classify` は印が無ければ unknown に倒す）。【未 → #25】`tailscale serve` に 1 本足す操作に sudo が要るか／iOS Safari の実機
- オーナーが決める事: 端末の Cookie の配り方（§7。合言葉の案で書いた。「最初の訪問で自動」に倒すなら §7 と A21・A24 を直す）
