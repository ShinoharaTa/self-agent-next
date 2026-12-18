// 要求元の見分け（docs/design/m1-core.md §5.5 の 5・#50）。Unix ソケットの相手の pid の cgroup に、基盤の子の scope（san-….scope）が在るかを見る。
// Node に SO_PEERCRED の口は無いので、ss -x -p の出力から相手を探す。ss は名前（プロセス名・ソケットのパス）を逃がさずに出すので、
// 行は作られ得る前提で読む: 相手の inode は自分の側の行だけから取り（定まらなければ unknown）、相手の pid は /proc/<pid>/fd で確かめた物だけ使う。
// Linux だけ。ほかの OS では呼ばない（Mac は M7 で決める）。OS に依る所はこのファイルだけ。
// 罠: 繋がりの fd は Node の内部の口（_handle.fd）から取る。Node を上げて取れなくなると、ソケット経由の承認系は全部 unknown = 403 になる。
// Server は起動時に自分のソケットで 1 回試し、A3（san status）の peer_check に出す。Node を上げたら peer_check を見る。
import { execFile } from "node:child_process";
import { existsSync, fstatSync, readFileSync, readlinkSync } from "node:fs";
import type { Socket } from "node:net";

export type PeerOrigin = { kind: "outside" } | { kind: "turn"; unit: string } | { kind: "unknown"; reason: string };
export type PeerCheck = (socket: Socket) => Promise<PeerOrigin>;

// 差し替えられる口（テスト）。
export type PeerIo = {
  ss(): Promise<string>;                       // `ss -H -x -p` の stdout。走らない・時間切れは投げる
  readlink(path: string): string;              // 投げてよい
  readFile(path: string): string;              // 投げてよい
};

const SS_PATHS = ["/usr/bin/ss", "/usr/sbin/ss", "/bin/ss", "/sbin/ss"];
const SS_TIMEOUT_MS = 2000;
const SCOPE = /^san-.+\.scope$/;
// 1 行: …<自分の inode> <相手の名前> <相手の inode> users:((…))。名前に空白が入り得るので、右から読む
const LINE = /(?:^|\s)(\d+)\s+(\S+)\s+(\d+)\s+users:\(\((.*)\)\)\s*$/;
const HOLDER = /pid=(\d+),fd=(\d+)/g;

export type SsRow = { local: string; peer: string; holders: { pid: number; fd: number }[] };

// ss の出力を読む。形の違う行は捨てる（相手の inode が定まらない・確かめられる pid が無い、で unknown に落ちる）。
export function parseSs(out: string): SsRow[] {
  const rows: SsRow[] = [];
  for (const line of out.split("\n")) {
    const m = LINE.exec(line);
    if (!m) continue;
    const holders = [...m[4]!.matchAll(HOLDER)].map((h) => ({ pid: Number(h[1]), fd: Number(h[2]) }));
    rows.push({ local: m[1]!, peer: m[3]!, holders });
  }
  return rows;
}

// /proc/<pid>/cgroup の中身から、san- で始まり .scope で終わる単位を探す（内側の物）。無ければ null。
export function scopeOf(cgroup: string): string | null {
  let unit: string | null = null;
  for (const line of cgroup.split("\n")) {
    const i = line.indexOf(":", line.indexOf(":") + 1);
    if (i < 0) continue;
    for (const seg of line.slice(i + 1).split("/")) if (SCOPE.test(seg)) unit = seg;
  }
  return unit;
}

// 自分の側（Server が受けた繋がり）の inode から、相手を判定する。
export async function originOf(ino: string, io: PeerIo): Promise<PeerOrigin> {
  let out: string;
  try {
    out = await io.ss();
  } catch (e) {
    return { kind: "unknown", reason: `ss を走らせられない（${e instanceof Error ? e.message : String(e)}）` };
  }
  const rows = parseSs(out);
  // 相手の inode: 自分の側の行から。作られた行で 2 通り以上になったら定めない
  const peers = new Set(rows.filter((r) => r.local === ino).map((r) => r.peer));
  if (peers.size !== 1) return { kind: "unknown", reason: peers.size === 0 ? "相手が見つからない（もう切れた）" : "相手が定まらない" };
  const peer = [...peers][0]!;
  if (peer === "0") return { kind: "unknown", reason: "相手が見つからない（もう切れた）" };
  // 相手の pid: 相手の inode の行に載る物のうち、その fd が本当にその socket を指す物だけ
  const pids = new Set<number>();
  for (const r of rows) {
    if (r.local !== peer) continue;
    for (const h of r.holders) {
      try {
        if (io.readlink(`/proc/${h.pid}/fd/${h.fd}`) === `socket:[${peer}]`) pids.add(h.pid);
      } catch {
        // 終わった・見えない。確かめられない物は使わない
      }
    }
  }
  if (pids.size === 0) return { kind: "unknown", reason: "相手のプロセスを確かめられない" };
  // どれか 1 つでも基盤の子の scope に居れば turn。読めない物が在れば unknown
  let unreadable = false;
  for (const pid of pids) {
    let cg: string;
    try {
      cg = io.readFile(`/proc/${pid}/cgroup`);
    } catch {
      unreadable = true;
      continue;
    }
    const unit = scopeOf(cg);
    if (unit) return { kind: "turn", unit };
  }
  return unreadable ? { kind: "unknown", reason: "相手の cgroup を読めない" } : { kind: "outside" };
}

function findSs(): string | null {
  return SS_PATHS.find((p) => existsSync(p)) ?? null;
}

// 本物の io。ss は絶対パスで、引数は固定、シェルを通さず、2 秒で切る。
export function realPeerIo(ssPath: string | null = findSs()): PeerIo {
  return {
    ss: () =>
      new Promise((resolve, reject) => {
        if (!ssPath) return reject(new Error("ss が無い"));
        execFile(ssPath, ["-H", "-x", "-p"], { encoding: "utf8", timeout: SS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
          if (err) return reject(err);
          resolve(stdout);
        });
      }),
    readlink: (p) => readlinkSync(p),
    readFile: (p) => readFileSync(p, "utf8"),
  };
}

// Server が受けた繋がりの inode。Node は fd を公に出さないので、内側の _handle.fd を読む（取れなければ null）。
export function socketIno(socket: Socket): string | null {
  const fd = (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;
  if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
  try {
    return String(fstatSync(fd, { bigint: true }).ino);
  } catch {
    return null;
  }
}

// 同時に来た要求の ss を 1 本にまとめる。走っている間に来た要求は、その次の 1 本（今の 1 本が終わってから起こす）を一緒に待つ。
// 走っている途中の 1 本の出力には、後から繋いだ相手が載っていないかもしれないので使わない。結果は使い回さない。
export function coalesce(run: () => Promise<string>): () => Promise<string> {
  let running: Promise<string> | null = null;
  let next: Promise<string> | null = null;
  const start = (): Promise<string> => {
    const p = run().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  };
  return () => {
    if (next) return next;
    if (!running) return start();
    next = running.then(() => undefined, () => undefined).then(() => {
      next = null;
      return start();
    });
    return next;
  };
}

export function createPeerCheck(io: PeerIo = realPeerIo()): PeerCheck {
  const ss = coalesce(() => io.ss());
  const shared: PeerIo = { ...io, ss };
  return async (socket) => {
    const ino = socketIno(socket);
    if (ino === null) return { kind: "unknown", reason: "繋がりの fd が取れない" };
    return originOf(ino, shared);
  };
}

// 既定: Linux なら本物、ほかは null（印だけで断る）。ほかの OS では起動時に 1 行残す。
export function defaultPeerCheck(platform: string = process.platform, log: (s: string) => void = console.log): PeerCheck | null {
  if (platform === "linux") return createPeerCheck();
  log(`http: ${platform} では要求元の cgroup を確かめない（印 X-San-Turn だけで断る）`);
  return null;
}
