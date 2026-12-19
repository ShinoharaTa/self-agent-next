// カードの中身と押下の見分け（src/discord/cards.ts の buildCard・componentsOf・Cards.check）を、Server と Discord なしで。
// docs/design/discord.md §3.3 の 1〜3（1 通・分ける・頭だけ・伏せ・囲いを破る字）と、押下の custom_id の形。
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCard, CARD_ONE_MAX, CARD_SPLIT_MAX, componentsOf, HEAD_MAX, inputText, resultLine, type ApprovalView } from "../../src/discord/cards.ts";

const view = (o: Partial<ApprovalView> = {}): ApprovalView => ({
  id: "a1", kind: "permission", session_id: "s1", turn_id: "t1", tool: "Bash", summary: "", input: { command: "ls" },
  rule: "remote_destroy", kinds: ["remote_destroy"], danger: false, status: "pending", expires_at: 1_800_000_000_000, decided_at: null, via: null,
  input_sha256: "0123456789abcdef".repeat(4), ...o,
});
const ctx = { project: "proj", title: "題", reason: null, ownerId: "90001", strict: false, token: "fake-bot-credential-for-tests" };
const len = (s: string): number => [...s].length;

test("1 通: 頭（オーナー・場所・道具・型・残り）・全文・字数・input の頭 12 桁。許す・断る", () => {
  const b = buildCard(view({ input: { command: "gh release delete v1 --yes" } }), ctx);
  assert.equal(b.parts.length, 1);
  assert.equal(b.parts[0], "<@90001> 【承認】proj · 題 · Bash · 型 remote_destroy · 残り <t:1800000000:R>\n```\ngh release delete v1 --yes\n```\n全 26 字・切れ無し · input 0123456789ab");
  assert.deepEqual(b.spec, { kind: "permission", allow: true, deny: true });
  assert.deepEqual(componentsOf("a1", b.spec)[0]!.components.map((x: any) => x.custom_id), ["san:a:a1", "san:d:a1"]);
});

test("道具が Bash でなければ入力は JSON。理由は分類器の言葉と型", () => {
  const a = view({ tool: "mcp__x__delete_thing", input: { id: "x1" }, rule: "classifier", kinds: [] });
  assert.equal(inputText(a), '{\n  "id": "x1"\n}');
  const b = buildCard(a, { ...ctx, reason: "外へ送る" });
  assert.ok(b.parts[0]!.includes("· mcp__x__delete_thing · 分類器が止め続けた（理由: 外へ送る） · 残り"), b.parts[0]);
});

test("1800 字を超え 7200 字までは分けて出し、ボタンは最後の通。どの通も 2000 字以内", () => {
  const cmd = "echo " + "x".repeat(3994);
  const b = buildCard(view({ input: { command: cmd } }), ctx);
  assert.ok(b.parts.length >= 3);
  assert.ok(b.parts.every((p) => len(p) <= 2000));
  assert.ok(b.parts[0]!.startsWith("<@90001> 【承認】"));
  assert.ok(b.parts[0]!.includes(`（1/${b.parts.length}）`));
  assert.ok(b.parts.at(-1)!.endsWith("全 3999 字・切れ無し · input 0123456789ab"));
  assert.equal(b.parts.join("").split("x").length - 1, 3994, "全部出す");
  assert.equal(b.spec.allow, true);
  assert.ok(len(b.parts.join("")) > CARD_ONE_MAX);
});

test("7200 字を超えたら頭だけ・切ったと書き・許すを出さない", () => {
  const cmd = "echo " + "y".repeat(CARD_SPLIT_MAX);
  const b = buildCard(view({ input: { command: cmd } }), ctx);
  assert.equal(b.parts.length, 1);
  assert.ok(len(b.parts[0]!) <= 2000);
  assert.ok(b.parts[0]!.includes(" …［切った］\n```"));
  assert.ok(b.parts[0]!.includes(`全 ${len(cmd)} 字・切った`));
  assert.ok(b.parts[0]!.includes(`全 ${len(cmd)} 字のうち頭 ${HEAD_MAX} 字だけ出した。全文は CLI（\`san approval show a1\`）。許すのは CLI で`));
  assert.deepEqual(b.spec, { kind: "permission", allow: false, deny: true });
  assert.deepEqual(componentsOf("a1", b.spec)[0]!.components.map((x: any) => x.label), ["断る"]);
});

test("囲いを破る字: ` は ˋ に替えて、替えたと書く。@everyone などの記法も出口で潰す", () => {
  const b = buildCard(view({ input: { command: "echo '```\n@everyone <@1> [x](https://e.test)'" } }), ctx);
  const body = b.parts[0]!.split("```")[1]!;
  assert.ok(!body.includes("`"));
  assert.ok(body.includes("ˋˋˋ"));
  assert.equal(b.parts[0]!.split("```").length, 3, "囲いは 1 組だけ");
  assert.ok(!/@everyone|<@1>|\]\(/.test(body), body);
  assert.ok(b.parts[0]!.includes("（入力の ` は ˋ に替えて見せている）"));
});

test("伏せた所・危険の印は許すを出さない。名前に伏せた所が在っても同じ（伏せる側）", () => {
  const masked = buildCard(view({ input: { command: "export API_TOKEN=abcDEF123456ghiJKL789xyz" } }), ctx);
  assert.equal(masked.spec.allow, false);
  assert.ok(masked.parts[0]!.includes("伏せた 1 か所"));
  const danger = buildCard(view({ danger: true }), ctx);
  assert.equal(danger.spec.allow, false);
  assert.ok(danger.parts[0]!.includes("危険の印: 2 段目と PIN は次の PR。許すなら CLI で `san approve a1 --danger`"));
  const title = buildCard(view(), { ...ctx, title: "password=abcDEF123456ghiJKL789xyz" });
  assert.equal(title.spec.allow, false);
  // 厳しい設定（秘密を読んだターン）は 12 字から伏せる
  const strict = buildCard(view({ input: { command: "echo aB3dE6hJ9kM2" } }), { ...ctx, strict: true });
  assert.ok(!strict.parts[0]!.includes("aB3dE6hJ9kM2"));
  assert.equal(strict.spec.allow, false);
  // Bot のトークンは必ず伏せる
  const tok = buildCard(view({ input: { command: `echo ${ctx.token}` } }), ctx);
  assert.ok(!tok.parts[0]!.includes(ctx.token));
});

test("質問: 1 つ選ぶ（ボタン）・複数（select）・選択肢の数が多い・問いが 2 つ", () => {
  const q = (o: Record<string, unknown> = {}) => ({ question: "どれ？", header: "方針", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "" }], ...o });
  const one = buildCard(view({ kind: "question", tool: "AskUserQuestion", rule: "question", kinds: null, questions: [q()] }), ctx);
  assert.equal(one.parts[0], "<@90001> 【質問】proj · 題 · 残り <t:1800000000:R>\n［方針］どれ？\n1. A — a\n2. B");
  assert.deepEqual(one.spec.question, { text: "どれ？", labels: ["A", "B"], multi: false, other: true });
  const rows = componentsOf("a1", one.spec);
  assert.deepEqual(rows.map((r) => r.components.map((x: any) => x.custom_id)), [["san:o:a1:0", "san:o:a1:1"], ["san:x:a1"]]);
  const multi = buildCard(view({ kind: "question", questions: [q({ multiSelect: true })] }), ctx);
  const sel = componentsOf("a1", multi.spec)[0]!.components[0] as any;
  assert.equal(sel.type, 3);
  assert.deepEqual(sel.options.map((o: any) => o.value), ["0", "1"]);
  const many = buildCard(view({ kind: "question", questions: [q({ options: Array.from({ length: 21 }, (_, i) => ({ label: `o${i}`, description: "" })) })] }), ctx);
  assert.equal(many.spec.question, undefined);
  assert.deepEqual(componentsOf("a1", many.spec), []);
  const two = buildCard(view({ kind: "question", questions: [q(), q()] }), ctx);
  assert.equal(two.spec.question, undefined);
  assert.ok(two.parts[0]!.includes("問いが 2 個あるので Discord では答えられない。CLI で `san answer a1 …`"));
});

test("結果の 1 行: どう・誰が・いつ", () => {
  assert.equal(resultLine({ kind: "permission", status: "allowed", via: "discord", decided_at: 1_800_000_000_000 }), "→ 許した（オーナー · Discord） · <t:1800000000:t>");
  assert.equal(resultLine({ kind: "question", status: "allowed", via: "cli", decided_at: null }), "→ 答えた（オーナー · CLI）");
  assert.equal(resultLine({ kind: "permission", status: "expired", via: "timer", decided_at: null }), "→ 時間切れで断った（Server · 時間切れ）");
  assert.equal(resultLine({ kind: "permission", status: "cancelled", via: "system", decided_at: null }), "→ 取り消した（ターンが止まった）（Server）");
});
