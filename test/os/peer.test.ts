// 要求元の見分け（src/os/peer.ts・#50）。ss の出力の読み方・作られた行・/proc での確かめ・cgroup の読み方。最後に本物のソケットで 1 回。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coalesce, createPeerCheck, defaultPeerCheck, doorOf, lastUnitOf, originOf, parseSs, parseUnitProps, realPeerIo, scopeOf, type FileInfo, type PeerIo, type PeerOrigin, type UnitProps } from "../../src/os/peer.ts";

const SERVER = "u_str ESTAB 0      0      /run/user/1000/san/api.sock 500 * 600 users:((\"MainThread\",pid=10,fd=22))";
const CLIENT = "u_str ESTAB 0      0                            * 600 * 500 users:((\"node\",pid=20,fd=5))";
const OUTSIDE = "0::/user.slice/user-1000.slice/app.slice/tmux-spawn-x.scope\n";
const TURN = "0::/user.slice/user-1000.slice/app.slice/san-sv1-t1.scope\n";

function fakeIo(o: { ss: string | Error; fds?: Record<string, string>; cgroups?: Record<number, string>; stats?: Record<number, string>; unit?: (name: string) => Promise<UnitProps>; files?: Record<string, FileInfo> }): PeerIo & { calls: string[] } {
  const calls: string[] = [];
  return {
    lstat: (p: string) => {
      const f = (o.files ?? DEFAULT_FILES)[p];
      if (!f) throw new Error("ENOENT");
      return f;
    },
    ...(o.unit ? { unit: (name: string) => (calls.push(`unit ${name}`), o.unit!(name)) } : {}),
    calls,
    ss: async () => {
      calls.push("ss");
      if (o.ss instanceof Error) throw o.ss;
      return o.ss;
    },
    readlink: (p) => {
      const v = o.fds?.[p];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
    readFile: (p) => {
      const st = /^\/proc\/(\d+)\/stat$/.exec(p);
      if (st) {
        const v = o.stats?.[Number(st[1])];
        if (v === undefined) throw new Error("ENOENT");
        return v;
      }
      const pid = Number(/^\/proc\/(\d+)\/cgroup$/.exec(p)?.[1]);
      const v = o.cgroups?.[pid];
      if (v === undefined) throw new Error("ENOENT");
      return v;
    },
  };
}

test("parseSs: 右から読む（名前に空白が在っても）。users の pid・fd を全部拾う", () => {
  const rows = parseSs([SERVER, "u_str ESTAB 0 0 /tmp/a b 700 * 701 users:((\"x\",pid=1,fd=3),(\"y\",pid=2,fd=4))", "u_str LISTEN 0 0 /x 9 * 0", ""].join("\n"));
  assert.deepEqual(rows, [
    { local: "500", peer: "600", holders: [{ pid: 10, fd: 22 }] },
    { local: "700", peer: "701", holders: [{ pid: 1, fd: 3 }, { pid: 2, fd: 4 }] },
  ]);
});

test("scopeOf: san- で始まり .scope で終わる単位を探す（無ければ null）", () => {
  assert.equal(scopeOf(TURN), "san-sv1-t1.scope");
  assert.equal(scopeOf(OUTSIDE), null);
  assert.equal(scopeOf("0::/user.slice/app.slice/san-x.service\n"), null);
  assert.equal(scopeOf("12:pids:/user.slice\n0::/user.slice/app.slice/san-a-b.scope/sub\n"), "san-a-b.scope");
  assert.equal(scopeOf(""), null);
});

test("originOf: 相手の pid の cgroup が san-….scope → turn、ほか → outside", async () => {
  const fds = { "/proc/20/fd/5": "socket:[600]" };
  assert.deepEqual(await originOf("500", fakeIo({ ss: `${SERVER}\n${CLIENT}\n`, fds, cgroups: { 20: TURN } })), { kind: "turn", unit: "san-sv1-t1.scope" });
  assert.deepEqual(await originOf("500", fakeIo({ ss: `${SERVER}\n${CLIENT}\n`, fds, cgroups: { 20: OUTSIDE } })), { kind: "outside" });
});

test("originOf: 取れない時は unknown（ss が走らない・相手が居ない・fd が違う・cgroup を読めない）", async () => {
  const fds = { "/proc/20/fd/5": "socket:[600]" };
  const kinds = async (io: PeerIo) => (await originOf("500", io)).kind;
  assert.equal(await kinds(fakeIo({ ss: new Error("ss が無い") })), "unknown");
  assert.equal(await kinds(fakeIo({ ss: CLIENT })), "unknown");                                       // 自分の側の行が無い
  assert.equal(await kinds(fakeIo({ ss: SERVER })), "unknown");                                       // 相手の行が無い（もう切れた）
  assert.equal(await kinds(fakeIo({ ss: `${SERVER}\n${CLIENT}`, fds: {}, cgroups: { 20: OUTSIDE } })), "unknown");   // 相手が終わった
  assert.equal(await kinds(fakeIo({ ss: `${SERVER}\n${CLIENT}`, fds: { "/proc/20/fd/5": "socket:[999]" }, cgroups: { 20: OUTSIDE } })), "unknown");
  assert.equal(await kinds(fakeIo({ ss: `${SERVER}\n${CLIENT}`, fds })), "unknown");                 // cgroup を読めない
  assert.equal(await kinds(fakeIo({ ss: "形の違う出力" })), "unknown");
});

test("originOf: 名前に改行を入れて作った行は、確かめられないので効かない（外に見せかけられない）", async () => {
  // 子（pid 20）がプロセス名に改行を入れて自分の行を割り、別のソケットのパスで「外の pid 30 が持つ」行を作った
  const broken = "u_str ESTAB 0 0 * 600 * 500 users:((\"ab\ncd\",pid=20,fd=5))";
  const forged = "u_str ESTAB 0 0 /tmp/x\nu_str ESTAB 0 0 * 600 * 500 users:((\"bash\",pid=30,fd=3))\n 800 * 0 users:((\"node\",pid=20,fd=7))";
  const io = fakeIo({ ss: [SERVER, broken, forged].join("\n"), fds: { "/proc/20/fd/5": "socket:[600]", "/proc/30/fd/3": "socket:[123]" }, cgroups: { 20: TURN, 30: OUTSIDE } });
  assert.equal((await originOf("500", io)).kind, "unknown");
  // 自分の側の行を作って相手を 2 通りにした → 定めない
  const twin = "u_str ESTAB 0 0 /run/user/1000/san/api.sock 500 * 900 users:((\"MainThread\",pid=10,fd=22))";
  const io2 = fakeIo({ ss: [SERVER, twin, CLIENT, "u_str ESTAB 0 0 * 900 * 500 users:((\"bash\",pid=30,fd=3))"].join("\n"), fds: { "/proc/20/fd/5": "socket:[600]", "/proc/30/fd/3": "socket:[900]" }, cgroups: { 20: TURN, 30: OUTSIDE } });
  assert.deepEqual(await originOf("500", io2), { kind: "unknown", reason: "相手が定まらない" });
  // 確かめられた持ち主のどれかが scope の中なら turn（外の pid を足しても外にならない）
  const io3 = fakeIo({ ss: [SERVER, `${CLIENT.replace("))", "),(\"bash\",pid=30,fd=3))")}`].join("\n"), fds: { "/proc/20/fd/5": "socket:[600]", "/proc/30/fd/3": "socket:[600]" }, cgroups: { 20: TURN, 30: OUTSIDE } });
  assert.equal((await originOf("500", io3)).kind, "turn");
});

test("coalesce: 走っている間に来た要求は次の 1 本にまとまる。結果は使い回さない", async () => {
  const runs: PromiseWithResolvers<string>[] = [];
  const ss = coalesce(() => {
    const r = Promise.withResolvers<string>();
    runs.push(r);
    return r.promise;
  });
  const first = ss();
  const rest = [ss(), ss(), ss(), ss()];
  assert.equal(runs.length, 1);
  runs[0]!.resolve("1");
  assert.equal(await first, "1");
  await new Promise((r) => setImmediate(r));
  assert.equal(runs.length, 2);                     // 走っている間に来た 4 つで 1 本
  runs[1]!.resolve("2");
  assert.deepEqual(await Promise.all(rest), ["2", "2", "2", "2"]);
  const later = ss();                                // 終わった後の要求はまた走る
  assert.equal(runs.length, 3);
  runs[2]!.reject(new Error("x"));
  await assert.rejects(later);
  const again = ss();
  assert.equal(runs.length, 4);
  runs[3]!.resolve("4");
  assert.equal(await again, "4");
});

test("defaultPeerCheck: Linux は本物、ほかは null で 1 行残す", () => {
  const logs: string[] = [];
  assert.equal(typeof defaultPeerCheck("linux", (s) => logs.push(s)), "function");
  assert.equal(defaultPeerCheck("darwin", (s) => logs.push(s)), null);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /darwin/);
});

test("本物: 一時のソケットに繋いだ相手（このプロセス）を見分ける", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "san-peer-"));
  const path = join(dir, "s.sock");
  const got = Promise.withResolvers<Socket>();
  const server = createServer((s) => got.resolve(s));
  await new Promise<void>((r) => server.listen(path, r));
  const c = connect(path);
  try {
    const s = await got.promise;
    const own = scopeOf(readFileSync("/proc/self/cgroup", "utf8"));
    const want = own ? { kind: "turn", unit: own } : { kind: "outside" };
    assert.deepEqual(await createPeerCheck(realPeerIo())(s), want);
    // ss が無い → unknown
    assert.equal((await createPeerCheck(realPeerIo(null))(s)).kind, "unknown");
    s.destroy();
  } finally {
    c.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 口の unit（D2a。docs/design/discord.md §3.4）----
const UNIT_DIR = "/home/u/.config/systemd/user";
const ME = process.getuid?.() ?? 0;
const DEFAULT_FILES: Record<string, FileInfo> = {
  [`${UNIT_DIR}/self-agent-next-discord.service`]: { regular: true, uid: ME },
  [`${UNIT_DIR}/self-agent-next-hand.service`]: { regular: true, uid: ME },
};
const DISCORD_CG = "0::/user.slice/user-1000.slice/app.slice/self-agent-next-discord.service\n";
const HAND_CG = "0::/user.slice/user-1000.slice/app.slice/self-agent-next-hand.service\n";
const CG_DIR = "/user.slice/user-1000.slice/app.slice";
const OK_UNIT = async (name: string): Promise<UnitProps> => ({ transient: "no", fragmentPath: `${UNIT_DIR}/${name}`, dropInPaths: "", activeState: "active", controlGroup: `${CG_DIR}/${name}` });
const STAT = "20 (node a) S 1 20 20 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 11 0 123456 1 1";
const FDS = { "/proc/20/fd/5": "socket:[600]" };

test("lastUnitOf・doorOf: 最後の単位が口の名前に完全一致だけ door。前方一致・下の cgroup・別の型は suspect。ほかは null", () => {
  assert.equal(lastUnitOf(DISCORD_CG), "self-agent-next-discord.service");
  assert.equal(lastUnitOf("12:pids:/x\n"), null);
  assert.deepEqual(doorOf(DISCORD_CG), { door: "discord", unit: "self-agent-next-discord.service" });
  assert.deepEqual(doorOf(HAND_CG), { door: "hand", unit: "self-agent-next-hand.service" });
  for (const unit of ["self-agent-next-discord-x.service", "self-agent-next-discordx.service", "self-agent-next-discord.scope", "self-agent-next-hand.service.bak", "self-agent-next-handx.service"]) {
    assert.deepEqual(doorOf(`0::/user.slice/app.slice/${unit}\n`), { suspect: unit }, unit);
  }
  assert.deepEqual(doorOf("0::/user.slice/app.slice/self-agent-next-discord.service/sub\n"), { suspect: "self-agent-next-discord.service" });
  assert.equal(doorOf("0::/user.slice/app.slice/self-agent-next.service\n"), null);   // Server 自身
  assert.equal(doorOf(OUTSIDE), null);
  assert.equal(doorOf(""), null);
});

test("parseUnitProps: Transient・FragmentPath を読む。無ければ投げる", () => {
  assert.deepEqual(parseUnitProps("Transient=no\nFragmentPath=/a/b.service\nDropInPaths=\nActiveState=active\nControlGroup=/a.slice/b.service\n"),
    { transient: "no", fragmentPath: "/a/b.service", dropInPaths: "", activeState: "active", controlGroup: "/a.slice/b.service" });
  assert.throws(() => parseUnitProps("Transient=no\n"));
});

test("originOf（口）: 入れた unit（Transient=no・置き場の直下）だけ door。一時の unit・別の置き場・確かめられない・名前が前方一致だけは suspect", async () => {
  const o = { unitDir: UNIT_DIR };
  const ss = `${SERVER}\n${CLIENT}\n`;
  const run = (cg: string, unit?: (n: string) => Promise<UnitProps>) => originOf("500", fakeIo({ ss, fds: FDS, cgroups: { 20: cg }, ...(unit ? { unit } : {}) }), o);
  assert.deepEqual(await run(DISCORD_CG, OK_UNIT), { kind: "door", via: "discord", unit: "self-agent-next-discord.service" });
  assert.deepEqual(await run(HAND_CG, OK_UNIT), { kind: "door", via: "hand", unit: "self-agent-next-hand.service" });
  const reason = async (cg: string, unit?: (n: string) => Promise<UnitProps>) => {
    const r = await run(cg, unit);
    return r.kind === "suspect" ? r.reason : r.kind;
  };
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), transient: "yes" })), "一時の unit");
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), fragmentPath: `/etc/systemd/user/${n}` })), "入れた unit ファイルでない");
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), fragmentPath: `${UNIT_DIR}/other.service` })), "入れた unit ファイルでない");
  assert.equal(await reason(DISCORD_CG, async () => { throw new Error("時間切れ"); }), "unit を確かめられない");
  assert.equal(await reason(DISCORD_CG), "unit を確かめられない");
  // 止まっている口の unit の名前で cgroup を手で作った: unit は動いていない／動いていても cgroup の道が違う
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), activeState: "inactive", controlGroup: "" })), "unit が動いていない");
  assert.equal(await reason("0::/user.slice/user-1000.slice/self-agent-next-discord.service\n", OK_UNIT), "cgroup が unit の物と違う");
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), controlGroup: "" })), "cgroup が unit の物と違う");
  assert.equal(await reason(DISCORD_CG, async (n) => ({ ...(await OK_UNIT(n)), dropInPaths: `${UNIT_DIR}/self-agent-next-discord.service.d/x.conf` })), "drop-in が在る");
  // unit ファイルが symlink・持ち主が別・lstat できない
  const withFile = async (f: FileInfo | null) => {
    const files: Record<string, FileInfo> = f ? { [`${UNIT_DIR}/self-agent-next-discord.service`]: f } : {};
    const r = await originOf("500", fakeIo({ ss, fds: FDS, cgroups: { 20: DISCORD_CG }, unit: OK_UNIT, files }), o);
    return r.kind === "suspect" ? r.reason : r.kind;
  };
  assert.equal(await withFile({ regular: false, uid: ME }), "unit ファイルが通常のファイルでない（symlink など）");
  assert.equal(await withFile({ regular: true, uid: ME + 1 }), "unit ファイルの持ち主が自分でない");
  assert.equal(await withFile(null), "unit を確かめられない");
  assert.equal(await withFile({ regular: true, uid: ME }), "door");
  assert.equal(await reason("0::/user.slice/app.slice/self-agent-next-discord-x.service\n", OK_UNIT), "unit 名が前方一致だけ");
  // scope の中（基盤の子）が先: 口の名前を持っていても turn
  assert.equal((await run("0::/user.slice/self-agent-next-discord.service/san-sv1-t1.scope\n", OK_UNIT)).kind, "turn");
  assert.equal((await run(OUTSIDE, OK_UNIT)).kind, "outside");
});

test("originOf（口）: 持ち主が口とほかに混ざる → suspect。pid と開始時刻で覚え、確かめられなかった時は覚えない", async () => {
  const twoHolders = `${SERVER}\n${CLIENT.replace("))", "),(\"bash\",pid=30,fd=3))")}\n`;
  const fds = { ...FDS, "/proc/30/fd/3": "socket:[600]" };
  const mixed = await originOf("500", fakeIo({ ss: twoHolders, fds, cgroups: { 20: DISCORD_CG, 30: OUTSIDE }, unit: OK_UNIT }), { unitDir: UNIT_DIR });
  assert.equal(mixed.kind, "suspect");
  const both = await originOf("500", fakeIo({ ss: twoHolders, fds, cgroups: { 20: DISCORD_CG, 30: HAND_CG }, unit: OK_UNIT }), { unitDir: UNIT_DIR });
  assert.equal(both.kind, "suspect");

  const memo = new Map<string, PeerOrigin>();
  const o = { unitDir: UNIT_DIR, memo };
  let fail = true;
  const io = fakeIo({ ss: `${SERVER}\n${CLIENT}\n`, fds: FDS, cgroups: { 20: DISCORD_CG }, stats: { 20: STAT }, unit: async (n) => { if (fail) throw new Error("x"); return OK_UNIT(n); } });
  assert.equal((await originOf("500", io, o)).kind, "suspect");
  assert.equal(memo.size, 0, "確かめられなかった時は覚えない");
  fail = false;
  assert.equal((await originOf("500", io, o)).kind, "door");
  assert.equal((await originOf("500", io, o)).kind, "door");
  assert.equal(io.calls.filter((c) => c.startsWith("unit")).length, 2, "2 回目からは覚えた物を使う");
  // 開始時刻が違えば（pid が使い回された）確かめ直す
  const io2 = fakeIo({ ss: `${SERVER}\n${CLIENT}\n`, fds: FDS, cgroups: { 20: DISCORD_CG }, stats: { 20: STAT.replace("123456", "999999") }, unit: OK_UNIT });
  assert.equal((await originOf("500", io2, o)).kind, "door");
  assert.equal(io2.calls.filter((c) => c.startsWith("unit")).length, 1);
});
