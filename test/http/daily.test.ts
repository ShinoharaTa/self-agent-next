// 毎朝の記録の数え方と API（src/core/daily.ts・A41・A42。docs/design/discord.md §6 の 1・§8 の D11 の受け入れ「記録に、分類器が通した push・マージ・
// 外への書き込みの数、断った数、カードの答えが出る」）。偽の基盤で道具の行・分類器の断り・カードを作り、時刻を進めて記録を作る。CLI の san report も
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { san } from "../cli/cli.ts";
import { USAGE } from "../helpers/harness.ts";
import { fakeClockOf, startApp, until, type App } from "./app.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const tool = (n: number, name: string, summary: string, ok = true): FakeStep => ({ emit: { type: "tool", callId: `c${n}`, name, summary, ok } });
function script(outside: string): FakeStep[][] {
  const done: FakeStep[] = [tool(9, "Bash", "git push origin feature"), { emit: { type: "result", conversationId: "c1", usage: USAGE } }];
  return [[
    { emit: { type: "started", conversationId: "c1" } },
    tool(1, "Bash", "git push origin main"),
    tool(2, "Bash", "gh pr merge 5 --squash"),
    tool(3, "Write", outside),
    tool(4, "Bash", "ls -la"),
    tool(5, "Bash", "git push origin broken", false),   // 失敗した道具は数えない
    { emit: { type: "auto_denied", callId: "c6", tool: "Bash", summary: "curl -X POST https://example.invalid", reasonType: "classifier", reason: "外への送り" } },
    // カードで許した push（同じ要求の道具の行はカードの答えに数え、分類器が通した数に入れない）
    { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push origin feature" } } },
    { waitAnswer: "r1", allow: done, deny: done },
  ]];
}

test("記録: 分類器が通した push・マージ・外への書き込み・断った数・カードの答え（CLI）。入れる前の窓は作らず、時刻を過ぎたら 1 回。0 件の日は「動きなし」", async () => {
  const tmpOut = "/var/tmp/san-daily-outside.txt";
  app = await startApp({ turns: script(tmpOut) });
  const clock = fakeClockOf(app);
  assert.equal((await app.call("GET", "/api/reports/daily", { via: "socket" })).json.report, null, "入れる前の窓は作らない");
  const p = await app.project("proj");
  const s = await app.call("POST", "/api/sessions", { via: "socket", body: { project_id: p.id, text: "直して" } });
  assert.equal(s.status, 200, s.text);
  const sid = s.json.session.id as string;
  let approval = "";
  await until(async () => {
    const w = (await app!.call("GET", "/api/inbox", { via: "socket" })).json.waiting as { approval?: { id: string } }[];
    approval = w.find((n) => n.approval)?.approval?.id ?? "";
    return approval !== "";
  }, "承認待ち");
  assert.equal((await app.call("POST", `/api/approvals/${approval}/decision`, { via: "socket", body: { behavior: "allow" } })).status, 200);
  await until(async () => (await app!.call("GET", `/api/sessions/${sid}`, { via: "socket" })).json.session.status === "idle", "終わり");
  // 12-15 16:40 JST → 12-16 08:00 JST（+1 秒）
  clock.advance(Date.UTC(2026, 11, 15, 23, 0, 2) - clock.now());
  const r = (await app.call("GET", "/api/reports/daily", { via: "socket" })).json.report;
  assert.equal(r.date, "2026-12-16");
  assert.equal(r.stored, true);
  assert.equal(r.posted_at, null);
  assert.deepEqual(r.counts.classifier, { push: 1, merge: 1, outside: 1, denied: 1 });
  assert.equal(r.counts.turns, 1);
  assert.equal(r.counts.sessions, 1);
  assert.equal(r.counts.sessions_new, 1);
  assert.equal(r.counts.ends.done, 1);
  assert.equal(r.counts.cards.total, 1);
  assert.equal(r.counts.cards.allowed, 1);
  assert.deepEqual(r.counts.cards.allowed_by, { discord: 0, cli: 1, other: 0 });
  assert.ok(r.lines.includes("分類器が通した: push 1 · マージ 1 · 作業フォルダの外への書き込み 1（概数。道具の行の要約に判定を掛け直した数。口が捨てた進み具合の投稿は含まない）"), r.lines.join("\n"));
  assert.ok(r.lines.includes("分類器が断った: 1"));
  assert.ok(r.lines.includes("カード 1（質問 0）: 許した 1（CLI 1） · 断った 0 · 時間切れ 0 · 取り消し 0 · 待ち 0"));
  // CLI は同じ行
  const out = await san(app, ["report"]);
  assert.equal(out.code, 0, out.err.join("\n"));
  assert.deepEqual(out.out, r.lines);
  // 日を指定（作った物はそのまま・作っていない過去の日はその場で数える・まだの日は 422）
  assert.deepEqual((await san(app, ["--json", "report", "--date", "2026-12-16"])).json.counts.classifier, r.counts.classifier);
  const past = (await app.call("GET", "/api/reports/daily?date=2026-12-15", { via: "socket" })).json.report;
  assert.equal(past.stored, false);
  assert.equal((await app.call("GET", "/api/reports/daily?date=2026-12-17", { via: "socket" })).status, 422);
  assert.equal((await app.call("GET", "/api/reports/daily?date=2026-13-01", { via: "socket" })).status, 422);
  // 次の日は動きなし
  clock.advance(24 * 60 * 60_000);
  const quiet = (await app.call("GET", "/api/reports/daily", { via: "socket" })).json.report;
  assert.equal(quiet.date, "2026-12-17");
  assert.deepEqual(quiet.lines, ["【毎朝の記録】12/16 08:00 〜 12/17 08:00（Asia/Tokyo）", "動きなし"]);
  assert.equal((app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM daily_reports").get() as { n: number }).n, 2);
});

test("A42（出した印）は口だけ・1 回だけ。A41 は右腕に 403", async () => {
  app = await startApp({ turns: [] }, { boot: { peer: async (s) => (await import("./app.ts")).peerByHeader(s) } });
  const ctx = app.running.ctx;
  ctx.db.prepare("INSERT INTO daily_reports (server_id, date, from_at, to_at, body, created_at) VALUES (?, '2026-12-15', 1, 2, ?, ?)")
    .run(ctx.serverId, JSON.stringify({ sessions: 0, sessions_new: 0, turns: 0, ends: {}, classifier: {}, cards: {}, pin: {}, hand: {} }), ctx.clock.now());
  ctx.db.prepare("UPDATE servers SET discord_enabled = 1").run();
  const cli = await app.call("POST", "/api/reports/daily/2026-12-15/posted", { via: "socket", body: {} });
  assert.equal(cli.json.error.code, "discord_only");
  const port = { via: "socket" as const, headers: { "X-Test-As": "discord" }, body: {} };
  assert.equal((await app.call("POST", "/api/reports/daily/2026-12-15/posted", port)).status, 204);
  assert.equal((await app.call("POST", "/api/reports/daily/2026-12-15/posted", port)).json.error.code, "already_posted");
  assert.equal((await app.call("POST", "/api/reports/daily/2026-12-14/posted", port)).status, 404);
  assert.equal((await app.call("GET", "/api/reports/daily", { via: "socket", headers: { "X-Test-As": "hand" } })).json.error.code, "hand_forbidden");
});
