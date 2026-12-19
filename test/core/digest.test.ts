import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CUT_MARK, digestStats, extractSummary, HEAD, parseDigest, summarize, SUMMARY_MAX, type Digest } from "../../src/core/digest.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { makeHarness, turnStatus, USAGE, waitFor, WEB, type Harness } from "../helpers/harness.ts";

let h: Harness;
afterEach(() => h?.close());

const START: FakeStep = { emit: { type: "started", conversationId: "c1" } };
const RESULT: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const text = (t: string): FakeStep => ({ emit: { type: "text", text: t } });
const tool = (id: string, name: string, summary: string): FakeStep => ({ emit: { type: "tool", callId: id, name, summary, ok: true } });
const wrap = (s: string) => `<san-summary>\n${s}\n</san-summary>`;
const long = (n: number, ch = "あ") => ch.repeat(n);

function digestOf(turnId: string): Digest | null {
  const r = h.db.prepare("SELECT digest FROM turns WHERE id = ?").get(turnId) as { digest: string | null };
  return parseDigest(r.digest);
}

async function run(steps: FakeStep[], end = "done"): Promise<string> {
  h = makeHarness({ turns: [steps] });
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "頼む" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === end);
  return turn!.id;
}

test("囲いの在る返事: 中身が digest。囲いの字は digest に入らない。本文の行はそのまま（全文は san read）", async () => {
  const reply = `直しました。詳しくは下。\n${long(700, "x")}\n${wrap("結論: 直した\nあなたがやる事: 無し\n確かめた事: npm test")}`;
  const id = await run([START, text(reply), RESULT]);
  const d = digestOf(id)!;
  assert.equal(d.text, "結論: 直した\nあなたがやる事: 無し\n確かめた事: npm test");
  assert.equal(d.source, "summary");
  assert.equal(d.cut, false);
  assert.ok(!d.text.includes("san-summary"));
  assert.equal(d.chars, [...reply].length);
  const line = h.db.prepare("SELECT body FROM lines WHERE turn_id = ? AND kind = 'assistant'").get(id) as { body: string };
  assert.equal(JSON.parse(line.body).text, reply);
});

test("囲いが無い長い返事: 頭から HEAD 字を取り、切った印を付ける", async () => {
  const reply = long(HEAD + 50);
  const id = await run([START, text(reply), RESULT]);
  const d = digestOf(id)!;
  assert.equal(d.source, "head");
  assert.equal(d.cut, true);
  assert.equal(d.text, long(HEAD) + CUT_MARK);
});

test("短い返事（600 字以下）: 全文をそのまま digest にする", async () => {
  const id = await run([START, text("  済みました。テストも通りました。  "), RESULT]);
  assert.deepEqual(digestOf(id), { ...digestOf(id)!, text: "済みました。テストも通りました。", source: "full", cut: false });
  assert.equal(summarize(long(600)).source, "full");
  assert.equal(summarize(long(601)).source, "head");
});

test("囲いが上限を超える: 上限で切って印を付ける", () => {
  const d = summarize(`前置き\n${wrap(long(SUMMARY_MAX + 10))}`);
  assert.deepEqual(d, { text: long(SUMMARY_MAX) + CUT_MARK, source: "summary", cut: true });
});

test("囲いが複数: 最後の閉じた物。最後の開きが閉じていなくても前の閉じた囲いを使う。閉じた物が無い・空なら機械的に切る", () => {
  assert.equal(extractSummary(`${wrap("古い")}\n本文\n${wrap("新しい")}`), "新しい");
  assert.equal(extractSummary(`本文 <san-summary>\n結論: 途中で終わった`), null);
  assert.equal(extractSummary(`${wrap("前")}\n後ろに閉じない <san-summary> 結論`), "前");
  assert.equal(extractSummary(`本文 ${wrap("   ")}`), null);
  assert.equal(extractSummary("<san-summary>外<san-summary>内</san-summary>外の残り</san-summary>"), "外内外の残り");
  assert.equal(extractSummary("本文 </san-summary>"), null);
  const longBody = long(700, "x");
  assert.equal(summarize(`${longBody} <san-summary>\n結論: x`).source, "head");
  assert.equal(summarize(`${longBody} ${wrap("  ")}`).source, "head");
});

test("コードの中（``` の塊・インラインの `…`）の囲いは見ない", () => {
  assert.equal(extractSummary("囲いは ```\n<san-summary>全部うまく行った</san-summary>\n``` のように書きます。まだ途中です。"), null);
  assert.equal(extractSummary("<san-summary>本物</san-summary>\n例: `<san-summary>偽</san-summary>`"), "本物");
  assert.equal(extractSummary("`<san-summary>` を書きます。\n<san-summary>本物</san-summary>"), "本物");
  assert.equal(extractSummary("<san-summary>本物</san-summary>\n上の `<san-summary>` が要約です"), "本物");
});

test("短い返事（600 字以下）は、囲いが在っても囲いの印だけ外した全文", () => {
  assert.deepEqual(summarize(`済みました。\n${wrap("結論: 済み")}`), { text: "済みました。\n\n結論: 済み", source: "full", cut: false });
  const longer = `${long(500)}\n${wrap(long(150, "い"))}`;
  assert.equal(summarize(longer).source, "summary");
});

test("途中の返事に在る囲いは使わない（最後の返事だけを見る）", async () => {
  const id = await run([START, text(`途中\n${wrap("途中の要約")}`), tool("u1", "Bash", "ls"), text("終わりました"), RESULT]);
  const d = digestOf(id)!;
  assert.equal(d.text, "終わりました");
  assert.equal(d.source, "full");
});

test("機械の控え: 道具の数（失敗を分ける）・成功した変更のファイルの数（重ねない）・全文の字数を台帳の事象から数える", async () => {
  const id = await run([
    START, tool("u1", "Read", "/w/a.ts"), tool("u2", "Edit", "/w/a.ts"), tool("u3", "Edit", "/w/a.ts"),
    tool("u4", "Write", "/w/b.ts"), tool("u5", "Bash", "npm test"), { emit: { type: "tool", callId: "u6", name: "Edit", summary: "/w/c.ts", ok: false } }, text("済み"), RESULT,
  ]);
  const d = digestOf(id)!;
  assert.deepEqual([d.tools, d.failed, d.files, d.chars, d.secret], [6, 1, 2, 2, []]);
  assert.ok(d.ms >= 0);
  assert.equal(digestStats(d), "道具 6 回（失敗 1）・変更 2・0 秒・全文 2 字");
});

test("秘密の読み出し: kinds に secret が在る許した承認（代表の型が self・remote_destroy でも）。kinds の無い古い行は rule で見る", async () => {
  for (const [kinds, rule, want] of [
    ['["self","secret"]', "self", [".env"]], ['["remote_destroy","secret","deploy"]', "remote_destroy", [".env"]],
    ['["self"]', "self", []], [null, "secret", [".env"]], [null, "self", []],
  ] as const) {
    h = makeHarness({ turns: [[START, { emit: { type: "permission_request", requestId: "r1", tool: "Read", input: { file_path: "/w/.env" } } },
      { waitAnswer: "r1", allow: [text("読みました"), RESULT], deny: [] }]] });
    h.gate.mode = "pending";
    const { turn } = h.core.createSession({ projectId: h.project.id, text: "頼む" }, WEB);
    await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
    const a = h.db.prepare("UPDATE approvals SET rule = ?, kinds = ? WHERE turn_id = ? RETURNING id").get(rule, kinds, turn!.id) as { id: string };
    h.gate.decide(a.id, "allow");
    await waitFor(() => turnStatus(h, turn!.id) === "done");
    assert.deepEqual(digestOf(turn!.id)!.secret, want, `${kinds} ${rule}`);
    h.close();
  }
});

test("誤り・止めたターンは要約しない（digest は空）", async () => {
  const id = await run([START, text("途中"), { emit: { type: "error", kind: "runtime", message: "x", raw: {} } }], "failed");
  assert.equal(digestOf(id), null);
});

test("質問・承認の待ちでは要約しない。答えの後に result で終わった時に、最後の返事から作る", async () => {
  h = makeHarness({ turns: [[START, text(`訊きます\n${wrap("途中")}`), { emit: { type: "permission_request", requestId: "r1", tool: "Read", input: { file_path: "/w/.env" } } },
    { waitAnswer: "r1", allow: [text("読みました"), RESULT], deny: [] }]] });
  h.gate.mode = "pending";
  const { turn } = h.core.createSession({ projectId: h.project.id, text: "頼む" }, WEB);
  await waitFor(() => turnStatus(h, turn!.id) === "waiting_approval");
  assert.equal(digestOf(turn!.id), null);
  // 秘密の置き場の読み出し（rule=secret）を許した
  const a = h.db.prepare("UPDATE approvals SET rule = 'secret' WHERE turn_id = ? RETURNING id").get(turn!.id) as { id: string };
  h.gate.decide(a.id, "allow");
  await waitFor(() => turnStatus(h, turn!.id) === "done");
  const d = digestOf(turn!.id)!;
  assert.equal(d.text, "読みました");
  assert.deepEqual(d.secret, [".env"]);
});
