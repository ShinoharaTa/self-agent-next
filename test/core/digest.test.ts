import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CUT_MARK, extractSummary, HEAD, parseDigest, summarize, SUMMARY_MAX, type Digest } from "../../src/core/digest.ts";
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

test("囲いが複数: 最後の 1 つだけ。閉じていない・空なら無いものとして機械的に切る", () => {
  assert.equal(extractSummary(`${wrap("古い")}\n本文\n${wrap("新しい")}`), "新しい");
  assert.equal(extractSummary(`本文 <san-summary>\n結論: 途中で終わった`), null);
  assert.equal(extractSummary(`${wrap("前")}\n後ろに閉じない <san-summary> 結論`), null);
  assert.equal(extractSummary(`本文 ${wrap("   ")}`), null);
  assert.equal(summarize(`本文 <san-summary>\n結論: x`).source, "full");
  assert.equal(summarize(`本文 <san-summary></san-summary>`).text, "本文 <san-summary></san-summary>");
});

test("途中の返事に在る囲いは使わない（最後の返事だけを見る）", async () => {
  const id = await run([START, text(`途中\n${wrap("途中の要約")}`), tool("u1", "Bash", "ls"), text("終わりました"), RESULT]);
  const d = digestOf(id)!;
  assert.equal(d.text, "終わりました");
  assert.equal(d.source, "full");
});

test("機械の控え: 道具の数・変えたファイルの数（重ねない）・全文の字数を台帳の事象から数える", async () => {
  const id = await run([
    START, tool("u1", "Read", "/w/a.ts"), tool("u2", "Edit", "/w/a.ts"), tool("u3", "Edit", "/w/a.ts"),
    tool("u4", "Write", "/w/b.ts"), tool("u5", "Bash", "npm test"), text("済み"), RESULT,
  ]);
  const d = digestOf(id)!;
  assert.deepEqual([d.tools, d.files, d.chars, d.secret], [5, 2, 2, []]);
  assert.ok(d.ms >= 0);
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
