// 認証（§4.1・§7）と印（§5.5 の 5）。段 1 のヘッダ・Host・Origin・Content-Type・本文の検査、端末の Cookie と合言葉。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { afterEach, test } from "node:test";
import { PAIR_MAX_MISSES, PAIR_TTL_MS } from "../../src/http/auth.ts";
import type { PeerCheck, PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { fakeClockOf, PUBLIC_ORIGIN, startApp, until, type App } from "./app.ts";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
const askTurn: FakeStep[] = [
  { emit: { type: "started", conversationId: "c1" } },
  { emit: { type: "permission_request", requestId: "r1", tool: "Bash", input: { command: "git push" } } },
  { waitAnswer: "r1", allow: [{ emit: { type: "text", text: "しました" } }, DONE], deny: [DONE] },
];

async function pendingApproval(a: App): Promise<string> {
  const p = await a.project();
  await a.call("POST", "/api/sessions", { body: { project_id: p.id, text: "push" } });
  await until(async () => (await a.call("GET", "/api/inbox")).json.waiting.length === 1, "承認待ち");
  return (await a.call("GET", "/api/inbox")).json.waiting[0].approval.id;
}

async function code(a: App): Promise<string> {
  const r = await a.call("POST", "/api/devices/pair-code", { via: "socket" });
  assert.equal(r.status, 200, r.text);
  return r.json.code;
}

const pairWith = (a: App, c: string, label = "phone") => a.call("POST", "/api/devices/pair", { body: { code: c, label }, cookie: null });

test("V2: Tailscale のヘッダが無い・違う要求は 403。大文字小文字は無視", async () => {
  app = await startApp({ turns: [askTurn] });
  for (const path of ["/api/me", "/api/status", "/api/sessions", "/api/inbox"]) {
    const r = await app.call("GET", path, { owner: false });
    assert.equal(r.status, 403, path);
    assert.equal(r.json.error.code, "owner_required");
  }
  assert.equal((await app.call("GET", "/api/me", { owner: false, headers: { "Tailscale-User-Login": "someone-else" } })).status, 403);
  assert.equal((await app.call("GET", "/api/me", { owner: false, headers: { "Tailscale-User-Login": "OWNER-LOGIN" } })).status, 200);
});

test("V2: 設定の owner_login が空なら、TCP は health 以外すべて 403", async () => {
  app = await startApp({ turns: [askTurn] }, { config: { owner_login: "" } });
  assert.equal((await app.call("GET", "/api/me")).status, 403);
  assert.equal((await app.call("GET", "/api/health")).status, 200);
  assert.equal((await app.call("GET", "/api/me", { via: "socket" })).status, 200);
});

test("待ち受けは 127.0.0.1 と、0700 のフォルダの 0600 のソケットだけ", async () => {
  app = await startApp({ turns: [askTurn] });
  assert.equal(app.running.http.address, "127.0.0.1");
  assert.equal(statSync(app.sock).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(app.sock)).mode & 0o777, 0o700);
  assert.ok(statSync(app.sock).isSocket());
});

test("書き込みは Origin が一致しなければ 403、Content-Type が JSON でなければ 415。Host が違えば 403", async () => {
  app = await startApp({ turns: [askTurn] });
  const body = { project_id: "p1" };
  const evil = await app.call("POST", "/api/sessions", { body, headers: { Origin: "https://evil.example" } });
  assert.equal(evil.status, 403);
  assert.equal(evil.json.error.code, "bad_origin");
  assert.equal((await app.call("POST", "/api/sessions", { body, headers: { Origin: undefined } })).status, 403);
  const ct = await app.call("POST", "/api/sessions", { body, headers: { "Content-Type": "text/plain" } });
  assert.equal(ct.status, 415);
  // public_origin からの要求は通る（Host と Origin の両方）
  const pub = await app.call("POST", "/api/sessions", { body, headers: { Origin: PUBLIC_ORIGIN, Host: new URL(PUBLIC_ORIGIN).host } });
  assert.equal(pub.status, 404);   // 検査を通り、プロジェクトが無い
  assert.equal((await app.call("GET", "/api/me", { headers: { Host: "localhost:1" } })).status, 403);
});

test("本文: JSON でなければ 400、オブジェクトでなければ 422、1MB を超えれば 413。誤りの本文にスタックやパスを出さない", async () => {
  app = await startApp({ turns: [askTurn] });
  const bad = await app.call("POST", "/api/sessions", { body: "{nope" });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "invalid_json");
  assert.equal((await app.call("POST", "/api/sessions", { body: "[1]" })).status, 422);
  const big = await app.call("POST", "/api/sessions", { body: JSON.stringify({ text: "x".repeat(1024 * 1024 + 10) }) });
  assert.equal(big.status, 413);
  for (const r of [bad, big]) {
    assert.deepEqual(Object.keys(r.json), ["error"]);
    assert.doesNotMatch(r.text, /\bat \w|\/home\/|node:internal/);
  }
});

test("A18: ヘッダが正しくても Cookie が無ければ 403 device_required。合言葉で組にした後は通る", async () => {
  app = await startApp({ turns: [askTurn] });
  const id = await pendingApproval(app);
  const no = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" } });
  assert.equal(no.status, 403);
  assert.equal(no.json.error.code, "device_required");
  const forged = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" }, cookie: "forged-value" });
  assert.equal(forged.status, 403);
  await app.pair();
  const ok = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, "allowed");
  // Cookie だけでヘッダが無ければ段 1 にも届かない
  assert.equal((await app.call("GET", "/api/me", { owner: false })).status, 403);
});

test("A21・A24: Cookie の属性。合言葉は 2 度使えない。URL は public_origin の #pair=", async () => {
  app = await startApp({ turns: [askTurn] });
  const r = await app.call("POST", "/api/devices/pair-code", { via: "socket" });
  assert.equal(r.json.url, `${PUBLIC_ORIGIN}/#pair=${r.json.code}`);
  assert.equal(r.json.expires_at, app.clock.now() + PAIR_TTL_MS);
  assert.ok(Buffer.from(r.json.code, "base64url").length >= 16);
  const first = await pairWith(app, r.json.code);
  assert.equal(first.status, 204);
  const cookie = String(first.headers["set-cookie"]?.[0]);
  assert.match(cookie, /^san_device=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=34560000$/);
  const again = await pairWith(app, r.json.code);
  assert.equal(again.status, 403);
  assert.equal(again.json.error.code, "bad_code");
  // A24 はソケットだけ
  assert.equal((await app.call("POST", "/api/devices/pair-code")).status, 404);
});

test("合言葉: 10 分で切れる。出し直すと前の物は無効", async () => {
  app = await startApp({ turns: [askTurn] });
  const c1 = await code(app);
  fakeClockOf(app).advance(PAIR_TTL_MS);
  assert.equal((await pairWith(app, c1)).status, 403);
  const c2 = await code(app);
  const c3 = await code(app);
  assert.equal((await pairWith(app, c2)).status, 403);
  assert.equal((await pairWith(app, c3)).status, 204);
});

test("合言葉: 誤りが 5 回で捨てる", async () => {
  app = await startApp({ turns: [askTurn] });
  const c = await code(app);
  for (let i = 0; i < PAIR_MAX_MISSES; i++) assert.equal((await pairWith(app, "wrong-code")).status, 403);
  assert.equal((await pairWith(app, c)).status, 403);
  const c2 = await code(app);
  for (let i = 0; i < PAIR_MAX_MISSES - 1; i++) await pairWith(app, "wrong-code");
  assert.equal((await pairWith(app, c2)).status, 204);
});

test("DB にトークンの平文が無い（SHA-256 の 16 進だけ）", async () => {
  app = await startApp({ turns: [askTurn] });
  const token = await app.pair();
  const db = app.running.ctx.db;
  const row = db.prepare("SELECT token_hash FROM devices").get() as { token_hash: string };
  assert.equal(row.token_hash, createHash("sha256").update(token).digest("hex"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (const f of [app.running.paths.ledger, app.running.paths.ledger + "-wal"]) {
    if (existsSync(f)) assert.equal(readFileSync(f).includes(Buffer.from(token)), false, f);
  }
  const audits = JSON.stringify(db.prepare("SELECT * FROM audit").all());
  assert.equal(audits.includes(token), false);
});

test("A22・A23: 端末の一覧（current つき）と失効。失効した Cookie は段 2 に届かない", async () => {
  app = await startApp({ turns: [askTurn] });
  await app.pair("one");
  const mine = app.cookie;
  const list = (await app.call("GET", "/api/devices")).json;
  assert.equal(list.length, 1);
  assert.equal(list[0].label, "one");
  assert.equal(list[0].current, true);
  assert.equal(typeof list[0].last_seen_at, "number");
  assert.equal((await app.call("GET", "/api/devices", { cookie: null })).status, 403);
  assert.equal((await app.call("DELETE", `/api/devices/${list[0].id}`)).status, 204);
  assert.equal((await app.call("GET", "/api/devices", { cookie: mine })).status, 403);
  assert.equal((await app.call("GET", "/api/me", { cookie: mine })).json.level, 1);
  assert.equal((await app.call("DELETE", `/api/devices/${list[0].id}`, { via: "socket" })).status, 404);
  assert.deepEqual((await app.call("GET", "/api/devices", { via: "socket" })).json, []);
});

test("印（X-San-Turn）: 在れば空文字でも、承認・設定・端末の API は 403。読む・頼む API は通る", async () => {
  app = await startApp({ turns: [askTurn] });
  const id = await pendingApproval(app);
  for (const turn of ["t1", ""]) {
    const h = { "X-San-Turn": turn };
    const r = await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow" }, headers: h });
    assert.equal(r.status, 403, `turn=${JSON.stringify(turn)}`);
    assert.equal(r.json.error.code, "marked_origin");
    assert.equal((await app.call("POST", "/api/projects", { via: "socket", body: { name: "x", path: app.workDir }, headers: h })).status, 403);
    assert.equal((await app.call("PATCH", "/api/projects/p1", { via: "socket", body: { name: "y" }, headers: h })).status, 403);
    assert.equal((await app.call("POST", "/api/devices/pair-code", { via: "socket", headers: h })).status, 403);
    assert.equal((await app.call("GET", "/api/devices", { via: "socket", headers: h })).status, 403);
    assert.equal((await app.call("DELETE", "/api/devices/d1", { via: "socket", headers: h })).status, 403);
    assert.equal((await app.call("GET", "/api/sessions", { via: "socket", headers: h })).status, 200);
  }
  // TCP でも（Cookie が在っても）断る
  await app.pair();
  const tcp = await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" }, headers: { "X-San-Turn": "t1" } });
  assert.equal(tcp.status, 403);
  assert.equal((await app.call("GET", `/api/approvals/${id}`)).json.status, "pending");
  const refused = app.running.ctx.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'approval.refuse_marked'").get() as { n: number };
  assert.equal(refused.n, 3);
});

// 要求元（#50）: ソケットの相手の見分けを偽で入れる。調べた回数も数える
function fakePeer(o: { current: PeerOrigin }): { peer: PeerCheck; calls: () => number } {
  let n = 0;
  return { peer: async () => (n++, o.current), calls: () => n };
}

test("要求元（#50）: ソケットの相手が基盤の子（turn）なら、印が無くても承認・設定・端末の API は 403 marked_origin。読む API は通る（D2a から全部の要求で調べる）", async () => {
  const o = { current: { kind: "outside" } as PeerOrigin };
  const f = fakePeer(o);
  app = await startApp({ turns: [askTurn] }, { boot: { peer: f.peer } });
  const id = await pendingApproval(app);
  o.current = { kind: "turn", unit: "san-sv1-t1.scope" };
  const before = f.calls();
  for (const path of ["/api/sessions", "/api/inbox", "/api/status", `/api/approvals/${id}`]) assert.equal((await app.call("GET", path, { via: "socket" })).status, 200, path);
  assert.equal(f.calls(), before + 4, "入口を決めるので、読む API でも 1 回ずつ調べる");
  const r = await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow" } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "marked_origin");
  for (const [m, path, body] of [["POST", "/api/projects", { name: "x", path: app.workDir }], ["PATCH", "/api/projects/p1", { name: "y" }], ["POST", "/api/devices/pair-code", undefined], ["GET", "/api/devices", undefined], ["DELETE", "/api/devices/d1", undefined]] as const) {
    const x = await app.call(m, path, { via: "socket", ...(body ? { body } : {}) });
    assert.equal(x.status, 403, `${m} ${path}`);
    assert.equal(x.json.error.code, "marked_origin");
  }
  assert.equal(f.calls(), before + 10);
  assert.equal((await app.call("GET", `/api/approvals/${id}`)).json.status, "pending");
  const rows = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE action = 'approval.refuse_marked'").all() as { detail: string }[];
  assert.deepEqual(rows.map((x) => JSON.parse(x.detail)), [{ reason: "peer", unit: "san-sv1-t1.scope" }]);
});

test("要求元（#50）: 確かめられない（unknown）なら 403 origin_unknown。外（outside）なら今までどおり通る", async () => {
  const o = { current: { kind: "outside" } as PeerOrigin };
  app = await startApp({ turns: [askTurn] }, { boot: { peer: fakePeer(o).peer } });
  const id = await pendingApproval(app);
  o.current = { kind: "unknown", reason: "相手が見つからない（もう切れた）" };
  const r = await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow" } });
  assert.equal(r.status, 403);
  assert.equal(r.json.error.code, "origin_unknown");
  const p = await app.call("POST", "/api/devices/pair-code", { via: "socket" });
  assert.equal(p.status, 403);
  assert.equal(p.json.error.code, "origin_unknown");
  assert.equal((await app.call("GET", `/api/approvals/${id}`)).json.status, "pending");
  const rows = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE action = 'approval.refuse_marked'").all() as { detail: string }[];
  assert.deepEqual(rows.map((x) => JSON.parse(x.detail)), [{ reason: "unknown", detail: "相手が見つからない（もう切れた）" }]);
  o.current = { kind: "outside" };
  assert.equal((await app.call("POST", "/api/devices/pair-code", { via: "socket" })).status, 200);
  assert.equal((await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow" } })).status, 200);
});

test("要求元（#50）: 印（X-San-Turn）だけでも 403 のまま（相手が外でも）。理由は header。TCP では相手を調べない", async () => {
  const o = { current: { kind: "outside" } as PeerOrigin };
  const f = fakePeer(o);
  app = await startApp({ turns: [askTurn] }, { boot: { peer: f.peer } });
  const id = await pendingApproval(app);
  const r = await app.call("POST", `/api/approvals/${id}/decision`, { via: "socket", body: { behavior: "allow" }, headers: { "X-San-Turn": "t1" } });
  assert.equal(r.json.error.code, "marked_origin");
  assert.equal((await app.call("GET", "/api/devices", { via: "socket", headers: { "X-San-Turn": "t1" } })).status, 403);
  const rows = app.running.ctx.db.prepare("SELECT detail FROM audit WHERE action = 'approval.refuse_marked'").all() as { detail: string }[];
  assert.deepEqual(rows.map((x) => JSON.parse(x.detail)), [{ reason: "header", turn: "t1" }]);
  await app.pair();
  o.current = { kind: "turn", unit: "san-sv1-t1.scope" };
  const n = f.calls();
  assert.equal((await app.call("GET", "/api/devices")).status, 200);
  assert.equal((await app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "allow" } })).status, 200);
  assert.equal(f.calls(), n);
});

test("要求元（#50）: 起動時の自己診断。見分けが働かなければ stderr に 1 行・A3 の peer_check は broken（待ち受けは止めない）。働けば ok、調べない OS は skipped", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
  app = await startApp({ turns: [] }, { boot: { peer: async () => ({ kind: "unknown", reason: "fd が取れない" }) } });
  assert.equal((await app.call("GET", "/api/status")).json.peer_check, "broken");
  assert.equal(logged.filter((l) => l.includes("要求元の見分けが働いていない")).length, 1);
  // 右腕の道具に当たる API（一覧・読む・頼む）は、要求元が分からなければ 403（discord.md §3.4）。ほか（status）は通る
  assert.equal((await app.call("GET", "/api/sessions", { via: "socket" })).json.error.code, "origin_unknown");
  assert.equal((await app.call("GET", "/api/status", { via: "socket" })).status, 200);
  await app.close();
  app = await startApp({ turns: [] });
  assert.equal((await app.call("GET", "/api/status")).json.peer_check, "ok");
  await app.close();
  app = await startApp({ turns: [] }, { boot: { peer: null } });
  assert.equal((await app.call("GET", "/api/status")).json.peer_check, "skipped");
});

test("本文の途中で切られた要求は、500 の行を stderr に出さない", async (t) => {
  app = await startApp({ turns: [askTurn] });
  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
  const s = connect({ host: "127.0.0.1", port: app.port });
  await new Promise<void>((r) => s.once("connect", () => r()));
  s.write(`POST /api/sessions HTTP/1.1\r\nHost: 127.0.0.1:${app.port}\r\nTailscale-User-Login: owner-login\r\nOrigin: http://127.0.0.1:${app.port}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"project_id":`);
  await new Promise((r) => setTimeout(r, 50));
  s.destroy();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(logged.filter((l) => l.startsWith("http:")), []);
  assert.equal((await app.call("GET", "/api/health")).status, 200);
});
