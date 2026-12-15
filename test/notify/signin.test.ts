import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createBus } from "../../src/core/bus.ts";
import { createCtx, ensureServer, type Ctx } from "../../src/core/store.ts";
import { CHECK_EVERY_MS, FIRST_CHECK_MS, startSigninWatch, type SigninWatch } from "../../src/notify/signin.ts";
import type { Probe, RuntimeId } from "../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "../helpers/fake-clock.ts";
import { waitFor } from "../helpers/harness.ts";
import { openTmpDb, type TmpDb } from "../helpers/tmp-db.ts";

const DAY = 24 * 60 * 60 * 1000;

type Env = { tmp: TmpDb; ctx: Ctx; clock: FakeClock; watch: SigninWatch; probes: { n: number } };
let env: Env | undefined;
afterEach(() => {
  env?.watch.stop();
  env?.tmp.close();
  env = undefined;
});

// probe は呼ばれた時の時刻から答えを作る（時計を進めても「何日後」を保てる）
function setup(answer: (now: number) => Probe | Error, opts: { timezone?: string | null; start?: number; id?: RuntimeId } = {}): Env {
  const tmp = openTmpDb();
  const clock = createFakeClock(opts.start ?? Date.UTC(2026, 11, 15, 7, 40));   // 16:40 +09:00
  const serverId = ensureServer(tmp.db, "test", clock.now());
  const ctx = createCtx(tmp.db, clock, createBus(), serverId);
  const probes = { n: 0 };
  const runtime = {
    id: opts.id ?? ("claude" as RuntimeId),
    async probe(): Promise<Probe> {
      probes.n++;
      const a = answer(clock.now());
      if (a instanceof Error) throw a;
      return a;
    },
  };
  const watch = startSigninWatch({ ctx, runtimes: [runtime], serverName: "test-srv", timezone: opts.timezone === undefined ? "Asia/Tokyo" : opts.timezone });
  env = { tmp, ctx, clock, watch, probes };
  return env;
}

type N = { kind: string; dedupe_key: string; body: string; session_id: string | null; handled_at: number | null };
const notices = (e: Env) => e.tmp.db.prepare("SELECT kind, dedupe_key, body, session_id, handled_at FROM notices ORDER BY created_at, rowid").all().map((r) => ({ ...r })) as N[];

async function tick(e: Env, ms: number, calls: number): Promise<void> {
  e.clock.advance(ms);
  await waitFor(() => e.probes.n === calls, `probe ${calls} 回`);
  await new Promise((r) => setImmediate(r));
}

test("起動の 30 秒後に probe し、6 日後に切れるなら Server の名前つきの知らせが 1 行出来る。同じ日は 2 行目を作らない", async () => {
  const e = setup((now) => ({ signedIn: true, expiresAt: now + 6 * DAY }));
  assert.deepEqual(e.watch.status(), []);
  await tick(e, FIRST_CHECK_MS - 1, 0);
  assert.equal(notices(e).length, 0);
  await tick(e, 1, 1);
  const got = notices(e);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], {
    kind: "signin_expiry", dedupe_key: "signin:claude:2026-12-15", session_id: null, handled_at: null,
    body: "test-srv の Claude のサインインが 2026-12-21 に切れます（あと 6 日）",
  });
  assert.deepEqual(e.watch.status(), [{ runtime: "claude", signed_in: true, expires_at: e.clock.now() + 6 * DAY, checked_at: e.clock.now() }]);
  // 同じ日にもう一度見ても増えない
  await e.watch.check();
  assert.equal(notices(e).length, 1);
});

test("24 時間ごとに見て、7 日前からは 1 日 1 行ずつ出る", async () => {
  const expiresAt = Date.UTC(2026, 11, 15, 7, 40) + 9 * DAY;
  const e = setup(() => ({ signedIn: true, expiresAt }));
  await tick(e, FIRST_CHECK_MS, 1);   // あと 9 日
  assert.equal(notices(e).length, 0);
  await tick(e, CHECK_EVERY_MS, 2);   // あと 8 日
  assert.equal(notices(e).length, 0);
  await tick(e, CHECK_EVERY_MS, 3);   // あと 7 日
  await tick(e, CHECK_EVERY_MS, 4);   // あと 6 日
  assert.deepEqual(notices(e).map((n) => n.dedupe_key), ["signin:claude:2026-12-17", "signin:claude:2026-12-18"]);
});

test("8 日後に切れるなら知らせを作らない（結果は status に残る）", async () => {
  const e = setup((now) => ({ signedIn: true, expiresAt: now + 8 * DAY }));
  await tick(e, FIRST_CHECK_MS, 1);
  assert.equal(notices(e).length, 0);
  assert.equal(e.watch.status().length, 1);
});

test("期限が無い（expiresAt=null）なら知らせを作らない", async () => {
  const e = setup(() => ({ signedIn: true, expiresAt: null }));
  await tick(e, FIRST_CHECK_MS, 1);
  assert.equal(notices(e).length, 0);
  assert.deepEqual(e.watch.status()[0]!.expires_at, null);
});

test("サインインしていなければ、1 日 1 行の知らせが出る", async () => {
  const e = setup(() => ({ signedIn: false, expiresAt: null }));
  await tick(e, FIRST_CHECK_MS, 1);
  await e.watch.check();
  assert.deepEqual(notices(e).map((n) => n.body), ["test-srv の Claude はサインインしていません"]);
  assert.equal(e.watch.status()[0]!.signed_in, false);
});

test("切れた後も知らせが出る", async () => {
  const e = setup((now) => ({ signedIn: true, expiresAt: now - 1 }));
  await tick(e, FIRST_CHECK_MS, 1);
  assert.deepEqual(notices(e).map((n) => n.body), ["test-srv の Claude のサインインが切れました"]);
});

test("日付は設定の時刻帯で区切る（+09:00 の 0 時を跨げば 2 行、UTC なら同じ日で 1 行）", async () => {
  const start = Date.UTC(2026, 11, 15, 14, 30) - FIRST_CHECK_MS;   // 最初の probe が 23:30 +09:00
  for (const [tz, want] of [["Asia/Tokyo", ["signin:claude:2026-12-15", "signin:claude:2026-12-16"]], ["UTC", ["signin:claude:2026-12-15"]]] as const) {
    const e = setup((now) => ({ signedIn: true, expiresAt: now + 3 * DAY }), { timezone: tz, start });
    await tick(e, FIRST_CHECK_MS, 1);
    e.clock.advance(60 * 60 * 1000);
    await e.watch.check();
    assert.deepEqual(notices(e).map((n) => n.dedupe_key), want, tz);
    e.watch.stop();
    e.tmp.close();
    env = undefined;
  }
});

test("probe が投げても落ちず、知らせを作らず、前の結果を残す", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  let fail = false;
  const e = setup((now) => (fail ? new Error("token=abc /home/x") : { signedIn: true, expiresAt: now + 30 * DAY }));
  await tick(e, FIRST_CHECK_MS, 1);
  const before = e.watch.status();
  fail = true;
  await tick(e, CHECK_EVERY_MS, 2);
  assert.deepEqual(e.watch.status(), before);
  assert.equal(notices(e).length, 0);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0]!.includes("token") && !logs[0]!.includes("/home"));
  assert.equal(e.clock.pending(), 1);   // 次の見張りは予約されている
});

test("stop の後は probe しない", async () => {
  const e = setup((now) => ({ signedIn: true, expiresAt: now + DAY }));
  e.watch.stop();
  e.clock.advance(FIRST_CHECK_MS + CHECK_EVERY_MS);
  await new Promise((r) => setImmediate(r));
  assert.equal(e.probes.n, 0);
  assert.equal(e.clock.pending(), 0);
});
