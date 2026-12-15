// 待っている承認は命令の全文を切らずに出す（inbox・session show・approval show・approve の前）。制御文字は見える形に。危険の印と rule も。
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { fakeClockOf, startApp, until, type App } from "../http/app.ts";
import { san } from "./cli.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

// 長い命令の後ろに危ない部分を隠し、端末を書き換える ESC と向きを変える U+202E を混ぜる
const TAIL = "&& git push --force origin main";
const COMMAND = `echo ${"x".repeat(120)} \x1b[2K‮ ${TAIL}`;
const SCRIPT: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: COMMAND } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }], deny: [{ emit: { type: "result", conversationId: "c1", usage: USAGE } }] },
];

function joined(lines: string[]): string {
  // 折り返しを外して 1 つの文字列に（「│ 」の後ろだけを繋ぐ）
  return lines.filter((l) => l.includes("│ ")).map((l) => l.slice(l.indexOf("│ ") + 2)).join("");
}

test("承認待ちの命令は全文（切らない・制御文字は見える形）。approve は決める前に全文を出す。幅を渡せば折り返す", async () => {
  app = await startApp({ turns: [SCRIPT, SCRIPT] });
  const dir = join(app.workDir, "p");
  mkdirSync(dir, { recursive: true });
  await san(app, ["project", "add", "p", dir]);
  const sid = (await san(app, ["--json", "session", "new", "p", "-m", "やって"])).json.session.id as string;
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.length === 1, "承認待ち");
  const aid = (await san(app, ["--json", "inbox"])).json.waiting[0].approval.id as string;
  const want = `echo ${"x".repeat(120)} <U+001B>[2K<U+202E> ${TAIL}`;

  for (const argv of [["inbox"], ["session", "show", sid], ["approval", "show", aid]]) {
    const r = await san(app, argv);
    assert.equal(r.code, 0, argv.join(" "));
    assert.equal(joined(r.out), want, argv.join(" "));
    assert.ok(r.out.some((l) => l.includes(aid) && l.includes("危険") && l.includes("vcs")), `${argv.join(" ")}: 危険の印と rule`);
    assert.ok(r.out.every((l) => !/[\x1b‮]/.test(l)), argv.join(" "));
  }

  // 幅 40: どの行も 40 桁に収まり、全文は欠けない
  const narrow = await san(app, ["approval", "show", aid], { columns: 40 });
  assert.ok(narrow.out.length > 4);
  for (const l of narrow.out) assert.ok([...l].length <= 40, l);
  assert.equal(joined(narrow.out), want);

  // approve: 危険なので --danger が無ければ 409。どちらでも先に全文が出る
  const first = await san(app, ["approve", aid]);
  assert.equal(first.code, 1);
  assert.equal(joined(first.out), want);
  const ok = await san(app, ["approve", aid, "--danger"]);
  assert.equal(ok.code, 0, ok.err.join("\n"));
  assert.equal(joined(ok.out), want);
  assert.match(ok.out.at(-1)!, /^許可した /);
  // --json は決めた結果の 1 行だけ
  const decided = await san(app, ["--json", "approval", "show", aid]);
  assert.equal(decided.json.status, "allowed");
  assert.equal(decided.json.input.command, COMMAND);

  // 時間切れの後の inbox は 1 行に切り、全文を見る命令を出す
  await until(async () => (await san(app!, ["--json", "session", "show", sid])).json.session.status === "idle", "idle");
  await san(app, ["send", sid, "もう一度"]);
  await until(async () => (await san(app!, ["--json", "inbox"])).json.waiting.some((n: { approval?: { status: string } }) => n.approval?.status === "pending"), "2 つ目");
  const bid = (await san(app, ["--json", "inbox"])).json.waiting.find((n: { approval?: { status: string } }) => n.approval?.status === "pending").approval.id as string;
  fakeClockOf(app).advance(16 * 60_000);
  await until(async () => (await san(app!, ["--json", "approval", "show", bid])).json.status === "expired", "時間切れ");
  const inbox = await san(app, ["inbox"]);
  assert.ok(inbox.out.some((l) => l.includes(`全文: san approval show ${bid}`)), inbox.text);
  assert.ok(!joined(inbox.out).includes(TAIL));
});
