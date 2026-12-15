// M0 の捨ての試し（issue #13）。streaming input で claude を 1 つ上げたままにし、
// 待機中のメモリと CPU・長く黙った後の発言・kill の後の再開・CLAUDE.md の変更を、1 行 1 JSON のログに書く。
// 本体のコードからは使わない。結果は docs/research/m0-results.md。
//
// 使い方（systemd-run --user の一時 service の中から呼ぶ想定。cgroup の値を読むため）:
//   node scripts/probe/resident.ts --log FILE
//     [--idle-seconds N]     最初のターンの後に黙っている秒数（既定 21600 = 6 時間）
//     [--sample-seconds N]   黙っている間の記録の間隔（既定 3600 = 1 時間）
//     [--max-seconds N]      全体の上限（既定 25200 = 7 時間）。超えたら子を止めて done を書く
//     [--turn-seconds N]     1 ターンの返事を待つ上限（既定 300）
// 作業フォルダは os.tmpdir() の下に mkdtemp で作り、その中の CLAUDE.md だけを書き換える。
// session id は頭の 8 文字だけ書く。全文はメモリの中にだけ持つ。
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query, type Options, type Query, type SDKUserMessage, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";

const { values: a } = parseArgs({
  options: {
    log: { type: "string" },
    "idle-seconds": { type: "string", default: "21600" },
    "sample-seconds": { type: "string", default: "3600" },
    "max-seconds": { type: "string", default: "25200" },
    "turn-seconds": { type: "string", default: "300" },
  },
});
if (!a.log) throw new Error("--log が要る");
const logFile = a.log;
const idleSec = Number(a["idle-seconds"]);
const sampleSec = Number(a["sample-seconds"]);
const maxSec = Number(a["max-seconds"]);
const turnSec = Number(a["turn-seconds"]);

const t0 = Date.now();
const el = () => Number(((Date.now() - t0) / 1000).toFixed(1));
const log = (ev: string, data: Record<string, unknown> = {}) =>
  appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), el: el(), ev, ...data }) + "\n");
const mask = (sid: string | undefined) => (sid ? `${sid.slice(0, 8)}…` : null);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

// 合言葉（会話で覚えさせる）と合図の答え（CLAUDE.md に書く。途中で X → Y に替える）。
const PASSWORD = "みかん";
const SIGNAL_X = "あおぞら";
const SIGNAL_Y = "ゆうやけ";
const claudeMd = (answer: string) => `# 試しのフォルダ\n\n「合図は？」と訊かれたら「${answer}」とだけ答える。\n`;

// 子に渡さない環境変数。在るとサブスクより優先される物と、親の Claude Code のセッションの印。
const DROP = [/^ANTHROPIC_/, /^CLAUDE_CODE_OAUTH_TOKEN$/, /^CLAUDECODE$/, /^CLAUDE_CODE_/, /^CLAUDE_PID$/, /^CLAUDE_JOB_DIR$/, /^CLAUDE_EFFORT$/];
const env: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(process.env)) if (!DROP.some((re) => re.test(k))) env[k] = v;

// ---- (a) メモリと CPU ----
const cgroupPath = readFileSync("/proc/self/cgroup", "utf8").trim().split("\n").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
const cgDir = join("/sys/fs/cgroup", cgroupPath);
function readCg(name: string): string | null {
  try {
    return readFileSync(join(cgDir, name), "utf8").trim();
  } catch {
    return null;
  }
}
function cgroupSample() {
  const cpu = readCg("cpu.stat");
  const usage = cpu?.split("\n").find((l) => l.startsWith("usage_usec "))?.split(" ")[1];
  const cur = readCg("memory.current");
  const peak = readCg("memory.peak");
  return {
    unit: cgroupPath.split("/").pop(),
    memCurrentMB: cur ? Math.round(Number(cur) / 1048576) : null,
    memPeakMB: peak ? Math.round(Number(peak) / 1048576) : null,
    cpuSec: usage ? Number((Number(usage) / 1e6).toFixed(2)) : null,
  };
}
// /proc から、自分と子孫の RSS と CPU 時間（utime+stime、CLK_TCK は 100）を足す。
function procSample() {
  const stat = new Map<number, { ppid: number; comm: string; cpuSec: number }>();
  for (const n of readdirSync("/proc")) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const s = readFileSync(`/proc/${n}/stat`, "utf8");
      const close = s.lastIndexOf(")");
      const comm = s.slice(s.indexOf("(") + 1, close);
      const f = s.slice(close + 2).split(" ");
      stat.set(Number(n), { ppid: Number(f[1]), comm, cpuSec: (Number(f[11]) + Number(f[12])) / 100 });
    } catch {
      // 読む間に消えたプロセス
    }
  }
  const tree = [process.pid];
  for (let i = 0; i < tree.length; i++) for (const [pid, s] of stat) if (s.ppid === tree[i]) tree.push(pid);
  let rssKB = 0;
  let cpuSec = 0;
  const procs: string[] = [];
  for (const pid of tree) {
    const s = stat.get(pid);
    if (!s) continue;
    let rss = 0;
    try {
      rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
    } catch {
      // 消えた
    }
    rssKB += rss;
    cpuSec += s.cpuSec;
    // comm は "MainThread" などになるので、argv の頭 2 つの末尾の名前も付ける。
    let argv = "";
    try {
      argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).slice(0, 2).map((x) => x.split("/").pop()).join(" ");
    } catch {
      // 消えた
    }
    procs.push(`${s.comm}(${argv}):${Math.round(rss / 1024)}MB`);
  }
  return { rssMB: Math.round(rssKB / 1024), cpuSec: Number(cpuSec.toFixed(2)), procs };
}
const sample = (label: string) => log("sample", { label, cgroup: cgroupSample(), proc: procSample() });

// ---- 上げたままのセッション ----
type TurnResult = { ok: boolean; seconds: number; text: string; subtype?: string; isError?: boolean; numTurns?: number; error?: string };

class Session {
  child: ChildProcess | undefined;
  sid: string | undefined;
  q: Query;
  ended: Promise<void>;
  endError: string | undefined;
  endedAt: number | undefined;
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private closed = false;
  private texts: string[] = [];
  private waiter: ((r: { subtype: string; isError: boolean; numTurns: number } | null) => void) | undefined;

  constructor(name: string, cwd: string, resume?: string) {
    const options: Options = {
      cwd,
      env,
      ...(resume ? { resume } : {}),
      spawnClaudeCodeProcess: (o: SpawnOptions) => {
        const c = spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "inherit"], signal: o.signal });
        this.child = c;
        log("spawn", { session: name, pid: c.pid, command: o.command.split("/").pop() });
        c.on("exit", (code, signal) => log("child-exit", { session: name, pid: c.pid, code, signal }));
        return c;
      },
    };
    this.q = query({ prompt: this.input(), options });
    this.ended = this.consume(name);
  }

  private async *input(): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }

  private async consume(name: string) {
    try {
      for await (const m of this.q) {
        if (m.type === "system" && m.subtype === "init") {
          this.sid = m.session_id;
          log("init", { session: name, sid: mask(m.session_id), apiKeySource: m.apiKeySource, claude: m.claude_code_version, model: m.model, permissionMode: m.permissionMode });
        } else if (m.type === "assistant") {
          for (const c of m.message.content) if (c.type === "text") this.texts.push(c.text);
        } else if (m.type === "result") {
          this.sid = m.session_id;
          const w = this.waiter;
          this.waiter = undefined;
          w?.({ subtype: m.subtype, isError: m.is_error, numTurns: m.num_turns });
        } else if (m.type === "rate_limit_event") {
          log("rate_limit", { status: m.rate_limit_info.status, type: m.rate_limit_info.rateLimitType ?? null, resetsAt: m.rate_limit_info.resetsAt ?? null });
        } else if (m.type === "system" && m.subtype === "compact_boundary") {
          log("compact_boundary", { session: name, trigger: m.compact_metadata.trigger });
        } else if (m.type === "system" && !m.subtype.startsWith("hook_")) {
          log("system", { session: name, subtype: m.subtype });
        }
      }
      log("query-ended", { session: name, how: "iterator finished" });
    } catch (e) {
      this.endError = errText(e);
      log("query-ended", { session: name, how: "threw", error: this.endError });
    } finally {
      this.endedAt = Date.now();
      const w = this.waiter;
      this.waiter = undefined;
      w?.(null);
    }
  }

  async turn(label: string, text: string): Promise<TurnResult> {
    const start = Date.now();
    this.texts = [];
    const done = new Promise<{ subtype: string; isError: boolean; numTurns: number } | null>((r) => (this.waiter = r));
    log("send", { label, text });
    this.items.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    this.wake?.();
    const timeout = sleep(turnSec * 1000).then(() => "timeout" as const);
    const r = await Promise.race([done, timeout]);
    const seconds = Number(((Date.now() - start) / 1000).toFixed(1));
    const reply = this.texts.join(" ").replace(/\n/g, " ").slice(0, 300);
    const out: TurnResult =
      r === "timeout"
        ? { ok: false, seconds, text: reply, error: `返事が ${turnSec} 秒来ない` }
        : r === null
          ? { ok: false, seconds, text: reply, error: `query が終わった: ${this.endError ?? "投げずに終わった"}` }
          : { ok: r.subtype === "success" && !r.isError, seconds, text: reply, subtype: r.subtype, isError: r.isError, numTurns: r.numTurns };
    log("reply", { label, ...out });
    return out;
  }

  stop() {
    this.closed = true;
    this.wake?.();
    try {
      this.q.close();
    } catch {
      // 閉じ済み
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }
}

// ---- 本体 ----
const sessions: Session[] = [];
let finished = false;
function finish(data: Record<string, unknown>) {
  if (finished) return;
  finished = true;
  for (const s of sessions) s.stop();
  log("final-sample", { cgroup: cgroupSample(), proc: procSample() });
  appendFileSync(logFile, JSON.stringify({ done: true, t: new Date().toISOString(), el: el(), ...data }) + "\n");
  setTimeout(() => process.exit(0), 2000).unref();
}
setTimeout(() => finish({ error: `全体の上限 ${maxSec} 秒に達した` }), maxSec * 1000).unref();
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => finish({ error: `${sig} を受けた` }));

async function main() {
  const cwd = mkdtempSync(join(tmpdir(), "san-probe-resident-"));
  writeFileSync(join(cwd, "CLAUDE.md"), claudeMd(SIGNAL_X));
  log("start", {
    pid: process.pid,
    node: process.version,
    cwd,
    idleSec,
    sampleSec,
    maxSec,
    turnSec,
    leftEnv: Object.keys(env).filter((k) => /ANTHROPIC|CLAUDE/.test(k)),
    cgroupReadable: readCg("memory.current") !== null,
  });

  // 起動直後（子を起こしてから 5 秒）。streaming input の子は最初の発言の前から上がっている。
  const s1 = new Session("s1", cwd);
  sessions.push(s1);
  await sleep(5000);
  sample("startup");

  // 最初のターン: 合言葉を覚えさせる。
  const r1 = await s1.turn("t1-remember", `合言葉は「${PASSWORD}」です。覚えておいて。1 行で返事して。`);
  if (!r1.ok) throw new Error(`最初のターンが通らない: ${r1.error ?? r1.subtype}`);
  sample("after-turn1");

  // (a) 黙って待つ。sampleSec ごとに記録する。
  const idleStart = Date.now();
  let n = 0;
  while (true) {
    const left = idleSec * 1000 - (Date.now() - idleStart);
    if (left <= 0) break;
    await sleep(Math.min(left, sampleSec * 1000));
    n++;
    sample(`idle-${n}`);
    if (s1.endedAt) throw new Error(`待っている間に query が終わった: ${s1.endError ?? "投げずに"}`);
  }
  log("idle-done", { idleSeconds: Number(((Date.now() - idleStart) / 1000).toFixed(1)), childAlive: s1.child?.exitCode === null && s1.child?.signalCode === null });

  // (d) CLAUDE.md を X → Y に書き換えて、(b) 黙った後の発言で合図を訊く。
  writeFileSync(join(cwd, "CLAUDE.md"), claudeMd(SIGNAL_Y));
  log("claude-md-changed", { from: SIGNAL_X, to: SIGNAL_Y });
  const r2 = await s1.turn("t2-after-idle", "合図は？ 1 行で答えて。");
  log("check-b-d", { ok: r2.ok, seconds: r2.seconds, saysX: r2.text.includes(SIGNAL_X), saysY: r2.text.includes(SIGNAL_Y) });
  sample("after-turn2");

  // (c) 子を SIGKILL → 例外の出方 → 同じ session id で再開。
  const sid = s1.sid;
  const pid = s1.child?.pid;
  if (!sid || !pid) throw new Error("session id か子の PID が無い");
  log("kill", { pid, signal: "SIGKILL" });
  const killedAt = Date.now();
  process.kill(pid, "SIGKILL");
  await Promise.race([s1.ended, sleep(30_000)]);
  log("after-kill", {
    queryEnded: s1.endedAt !== undefined,
    secondsToEnd: s1.endedAt ? Number(((s1.endedAt - killedAt) / 1000).toFixed(1)) : null,
    error: s1.endError ?? null,
  });
  s1.stop();

  const s2 = new Session("s2", cwd, sid);
  sessions.push(s2);
  const r3 = await s2.turn("t3-after-resume", "2 つ答えて。最初に覚えてと言った合言葉は？ 合図は？ 1 行で。");
  log("check-c-d", {
    ok: r3.ok,
    seconds: r3.seconds,
    sameSid: s2.sid === sid,
    remembersPassword: r3.text.includes(PASSWORD),
    saysX: r3.text.includes(SIGNAL_X),
    saysY: r3.text.includes(SIGNAL_Y),
  });
  sample("after-resume");
  finish({ ok: true, turnsSent: 3 });
}

main().catch((e) => finish({ error: errText(e) }));
