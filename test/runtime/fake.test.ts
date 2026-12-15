import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Clock, Gate, Scopes } from "../../src/ports.ts";
import { systemClock } from "../../src/lib/clock.ts";
import { FakeRuntime, type FakeScript, type FakeStep } from "../../src/runtime/fake.ts";
import type { Event, Runtime, TurnSpec, Usage } from "../../src/runtime/types.ts";
import { createFakeClock } from "../helpers/fake-clock.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const USAGE: Usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, modelCalls: 1, durationMs: 100 };
const START: Event = { type: "started", conversationId: "c1" };
const RESULT: Event = { type: "result", conversationId: "c1", usage: USAGE };

function spec(turnId = "t1"): TurnSpec {
  return {
    turnId, sessionId: "s1", cwd: "/tmp", model: null, effort: null, conversationId: null,
    prompt: "やって", env: { SAN_TURN: turnId }, unit: `san-x-${turnId}`, forceAsk: () => false,
  };
}

function fake(turns: FakeStep[][], clock: Clock = createFakeClock()): FakeRuntime {
  return new FakeRuntime({ turns }, clock);
}

async function collect(events: AsyncIterable<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const emits = (events: Event[]): FakeStep[] => events.map((e) => ({ emit: e }));

test("台本: 文", async () => {
  const events: Event[] = [START, { type: "text", text: "こんにちは" }, RESULT];
  assert.deepEqual(await collect(fake([emits(events)]).run(spec())), events);
});

test("台本: 道具", async () => {
  const events: Event[] = [START, { type: "tool", callId: "k1", name: "Read", summary: "README.md", ok: true }, { type: "text", text: "読んだ" }, RESULT];
  assert.deepEqual(await collect(fake([emits(events)]).run(spec())), events);
});

const ASK: Event = { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" }, title: "push" };
const PERMISSION: FakeStep[] = [
  { emit: START },
  { emit: ASK },
  { waitAnswer: "r1", allow: [{ emit: { type: "text", text: "通した" } }], deny: [{ emit: { type: "text", text: "断られた" } }] },
  { emit: RESULT },
];

// 許可の要求が出たら答えを返し、最後まで読む。
async function runWithAnswer(rt: FakeRuntime, behavior: "allow" | "deny"): Promise<Event[]> {
  const out: Event[] = [];
  for await (const e of rt.run(spec())) {
    out.push(e);
    if (e.type === "permission_request") {
      rt.answer("t1", behavior === "allow" ? { requestId: e.requestId, behavior } : { requestId: e.requestId, behavior, message: "だめ" });
    }
  }
  return out;
}

test("台本: 許可の要求 → 許可の枝", async () => {
  assert.deepEqual(await runWithAnswer(fake([PERMISSION]), "allow"), [START, ASK, { type: "text", text: "通した" }, RESULT]);
});

test("台本: 許可の要求 → 拒否の枝", async () => {
  assert.deepEqual(await runWithAnswer(fake([PERMISSION]), "deny"), [START, ASK, { type: "text", text: "断られた" }, RESULT]);
});

test("台本: 許可の要求は、答えが来るまで先へ行かない", async () => {
  const rt = fake([PERMISSION]);
  const it = rt.run(spec())[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, START);
  assert.deepEqual((await it.next()).value, ASK);
  let settled = false;
  const next = it.next().then((r) => { settled = true; return r; });
  await tick();
  assert.equal(settled, false);
  rt.answer("t1", { requestId: "other", behavior: "allow" });   // 別の requestId では進まない
  await tick();
  assert.equal(settled, false);
  rt.answer("t1", { requestId: "r1", behavior: "allow" });
  assert.deepEqual((await next).value, { type: "text", text: "通した" });
});

test("台本: 質問", async () => {
  const q: Event = {
    type: "question", requestId: "q1",
    questions: [{ question: "どれ?", header: "選ぶ", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
  };
  const rt = fake([[{ emit: START }, { emit: q }, { waitAnswer: "q1", allow: [{ emit: { type: "text", text: "B にした" } }], deny: [] }, { emit: RESULT }]]);
  const out: Event[] = [];
  for await (const e of rt.run(spec())) {
    out.push(e);
    if (e.type === "question") rt.answer("t1", { requestId: "q1", behavior: "allow", answers: { "どれ?": "B" } });
  }
  assert.deepEqual(out, [START, q, { type: "text", text: "B にした" }, RESULT]);
});

test("台本: 枠の上限", async () => {
  const resetsAt = 3_600_000;
  const events: Event[] = [
    START,
    { type: "quota", status: "rejected", window: "five_hour", resetsAt, raw: { rateLimitType: "five_hour" } },
    { type: "error", kind: "quota", message: "limit", resetsAt, raw: { subtype: "success", is_error: true } },
  ];
  assert.deepEqual(await collect(fake([emits(events)]).run(spec())), events);
});

test("台本: 失敗", async () => {
  const events: Event[] = [START, { type: "error", kind: "runtime", message: "error_during_execution", raw: { subtype: "error_during_execution" } }];
  assert.deepEqual(await collect(fake([emits(events)]).run(spec())), events);
});

test("台本: 途中で投げる", async () => {
  const rt = fake([[{ emit: START }, { emit: { type: "text", text: "途中" } }, { throw: "child exited" }, { emit: RESULT }]]);
  const out: Event[] = [];
  await assert.rejects(async () => { for await (const e of rt.run(spec())) out.push(e); }, { message: "child exited" });
  assert.deepEqual(out, [START, { type: "text", text: "途中" }]);
});

test("hang の途中で cancel すると error(kind=stopped) で終わる", async () => {
  const rt = fake([[{ emit: START }, { hang: true }, { emit: RESULT }]]);
  const it = rt.run(spec())[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, START);
  let settled = false;
  const next = it.next().then((r) => { settled = true; return r; });
  await tick();
  assert.equal(settled, false);
  await rt.cancel("t1");
  const ev = (await next).value as Event;
  assert.equal(ev.type, "error");
  assert.equal(ev.type === "error" && ev.kind, "stopped");
  assert.equal((await it.next()).done, true);
});

test("許可の答えを待つ間に cancel しても error(kind=stopped) で終わる", async () => {
  const rt = fake([PERMISSION]);
  const out: Event[] = [];
  for await (const e of rt.run(spec())) {
    out.push(e);
    if (e.type === "permission_request") await rt.cancel("t1");
  }
  assert.deepEqual(out.map((e) => e.type), ["started", "permission_request", "error"]);
  assert.equal(out[2]!.type === "error" && out[2]!.kind, "stopped");
});

test("終わりの Event の後に cancel しても、error(stopped) を足さない", async () => {
  const rt = fake([[{ emit: START }, { emit: RESULT }, { hang: true }]]);
  const out: Event[] = [];
  for await (const e of rt.run(spec())) {
    out.push(e);
    if (e.type === "result") await rt.cancel("t1");
  }
  assert.deepEqual(out, [START, RESULT]);
});

test("cancel は、待ちの中の反復が最後の Event を出し終えた後に解決する", async () => {
  const rt = fake([[{ emit: START }, { hang: true }]]);
  const it = rt.run(spec())[Symbol.asyncIterator]();
  await it.next();
  const order: string[] = [];
  const next = it.next().then((r) => { order.push(`event:${(r.value as Event).type}`); });
  await tick();
  await rt.cancel("t1").then(() => order.push("cancelled"));
  await next;
  assert.deepEqual(order, ["event:error", "cancelled"]);
});

test("cancel は、始まっていない・誰も読んでいない反復で固まらず、次に読まれた時に止まる", async () => {
  const notStarted = fake([[{ emit: START }, { hang: true }]]);
  const events = notStarted.run(spec());
  await notStarted.cancel("t1");
  assert.deepEqual((await collect(events)).map((e) => e.type), ["error"]);

  const unread = fake([[{ emit: START }, { hang: true }]]);
  const it = unread.run(spec())[Symbol.asyncIterator]();
  await it.next();   // START の yield で止まっている
  await unread.cancel("t1");
  const ev = (await it.next()).value as Event;
  assert.equal(ev.type === "error" && ev.kind, "stopped");
});

test("二重の answer は先勝ち", async () => {
  const rt = fake([PERMISSION]);
  const out: Event[] = [];
  for await (const e of rt.run(spec())) {
    out.push(e);
    if (e.type === "permission_request") {
      rt.answer("t1", { requestId: "r1", behavior: "deny", message: "だめ" });
      rt.answer("t1", { requestId: "r1", behavior: "allow" });
    }
  }
  assert.deepEqual(out, [START, ASK, { type: "text", text: "断られた" }, RESULT]);
});

test("sleep は偽の時計を進めた時だけ先へ行く", async () => {
  const clock = createFakeClock(1000);
  const rt = fake([[{ emit: START }, { sleep: 5000 }, { emit: RESULT }]], clock);
  const it = rt.run(spec())[Symbol.asyncIterator]();
  assert.deepEqual((await it.next()).value, START);
  let settled = false;
  const next = it.next().then((r) => { settled = true; return r; });
  await tick();
  assert.equal(clock.pending(), 1);
  clock.advance(4999);
  await tick();
  assert.equal(settled, false);
  clock.advance(1);
  assert.deepEqual((await next).value, RESULT);
  assert.equal(clock.now(), 6000);
});

test("sleep の途中で cancel すると時計の予約を外し、error(kind=stopped) で終わる", async () => {
  const clock = createFakeClock();
  const rt = fake([[{ sleep: 5000 }, { emit: RESULT }]], clock);
  const it = rt.run(spec())[Symbol.asyncIterator]();
  const next = it.next();
  await tick();
  await rt.cancel("t1");
  const ev = (await next).value as Event;
  assert.equal(ev.type === "error" && ev.kind, "stopped");
  assert.equal(clock.pending(), 0);
});

test("n 回目の run は turns[n] を使い、足りなければ最後を繰り返す。TurnSpec を順に残す", async () => {
  const rt = fake([[{ emit: { type: "text", text: "1" } }], [{ emit: { type: "text", text: "2" } }]]);
  const texts: string[] = [];
  for (const id of ["t1", "t2", "t3"]) {
    for await (const e of rt.run(spec(id))) if (e.type === "text") texts.push(e.text);
  }
  assert.deepEqual(texts, ["1", "2", "2"]);
  assert.deepEqual(rt.specs.map((s) => s.turnId), ["t1", "t2", "t3"]);
});

test("probe と fingerprint は台本の値。無ければ既定", async () => {
  const script: FakeScript = { probe: { signedIn: true, expiresAt: 123 }, fingerprint: "fp-1", turns: [] };
  const rt: Runtime = new FakeRuntime(script, createFakeClock());
  assert.deepEqual(await rt.probe(), { signedIn: true, expiresAt: 123 });
  assert.equal(rt.fingerprint({ model: null, effort: null }), "fp-1");
  const plain = fake([]);
  assert.deepEqual(await plain.probe(), { signedIn: true, expiresAt: null });
  assert.equal(plain.fingerprint({ model: "m", effort: "high" }), "fake");
  assert.deepEqual(await collect(plain.run(spec())), []);
});

test("偽の時計: 期限の来た物を時刻順に呼び、取り消した物は呼ばない", () => {
  const clock = createFakeClock();
  const calls: string[] = [];
  clock.setTimeout(() => calls.push("b"), 20);
  clock.setTimeout(() => { calls.push("a"); clock.setTimeout(() => calls.push("a2"), 5); }, 10);
  const cancel = clock.setTimeout(() => calls.push("x"), 15);
  cancel();
  clock.advance(30);
  assert.deepEqual(calls, ["a", "a2", "b"]);
  assert.equal(clock.now(), 30);
});

test("本物の時計: setTimeout を取り消せる", async () => {
  let fired = false;
  const cancel = systemClock.setTimeout(() => { fired = true; }, 1);
  cancel();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fired, false);
  assert.ok(Math.abs(systemClock.now() - Date.now()) < 1000);
});

test("ports.ts と runtime/types.ts は型だけ（実行時の値を持たない）", async () => {
  for (const file of ["src/ports.ts", "src/runtime/types.ts"]) {
    const mod: Record<string, unknown> = await import(join(ROOT, file));
    assert.deepEqual(Object.keys(mod), [], file);
    const src = readFileSync(join(ROOT, file), "utf8");
    for (const line of src.split("\n")) {
      assert.doesNotMatch(line, /^\s*(export\s+(const|let|var|function|class|enum|default|namespace)\b|import\s+(?!type\b))/, `${file}: ${line}`);
    }
  }
  // 型として使えることの確認（型検査で落ちなければよい）。
  const scopes: Scopes = { list: async () => [], stop: async () => {} };
  const gate: Pick<Gate, "mustAsk"> = { mustAsk: () => true };
  assert.equal(gate.mustAsk("/tmp", "Bash", {}), true);
  assert.deepEqual(await scopes.list("san-"), []);
});

// G6: このファイル群は node: と自分のファイル以外を import しない（ネットワークもサインインも要らない）。
// from 付き・副作用だけの import・動的 import の、指定の文字列を拾う。
function importSpecs(src: string): string[] {
  return [...src.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']/g)].map((m) => (m[1] ?? m[2])!);
}

test("import の拾い方: from・副作用だけ・動的 import を見る", () => {
  const q = '"';   // このファイル自体の検査に当たらないよう、引用符を差し込んで作る
  const src = `import a from ${q}node:fs${q};\nimport ${q}side-effect${q};\nconst m = await import(${q}dyn${q});\nimport type { X } from ${q}./x.ts${q};`;
  assert.deepEqual(importSpecs(src), ["node:fs", "side-effect", "dyn", "./x.ts"]);
});

test("#17 のファイルは node: と相対パスの .ts だけを import する", () => {
  const files = [
    "src/ports.ts", "src/runtime/types.ts", "src/lib/clock.ts", "src/runtime/fake.ts",
    "test/helpers/fake-clock.ts", ...readdirSync(join(ROOT, "test/runtime")).filter((f) => f.endsWith(".ts")).map((f) => `test/runtime/${f}`),
  ];
  for (const file of files) {
    for (const spec of importSpecs(readFileSync(join(ROOT, file), "utf8"))) {
      assert.match(spec, /^(node:|\.\.?\/.*\.ts$)/, `${file}: ${spec}`);
    }
  }
});
