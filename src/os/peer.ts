// 要求元の見分け（docs/design/m1-core.md §5.5 の 5・#50）。Unix ソケットの相手の pid の cgroup に、基盤の子の scope（san-….scope）が在るかを見る。
// Node に SO_PEERCRED の口は無いので、ss -x -p の出力から相手を探す。ss は名前（プロセス名・ソケットのパス）を逃がさずに出すので、
// 行は作られ得る前提で読む: 相手の inode は自分の側の行だけから取り（定まらなければ unknown）、相手の pid は /proc/<pid>/fd で確かめた物だけ使う。
// Linux だけ。ほかの OS では呼ばない（Mac は M7 で決める）。OS に依る所はこのファイルだけ。
// 罠: 繋がりの fd は Node の内部の口（_handle.fd）から取る。Node を上げて取れなくなると、ソケット経由の承認系は全部 unknown = 403 になる。
// Server は起動時に自分のソケットで 1 回試し、A3（san status）の peer_check に出す。Node を上げたら peer_check を見る。
// 口の unit（docs/design/discord.md §3.4。D2a）: 相手の cgroup の最後の単位が Discord の口・右腕の unit の名前に完全一致し、
// その unit が Transient=no・drop-in 無し・ActiveState=active・ControlGroup が相手の cgroup と一致し、FragmentPath が入れた unit ファイル（user の unit の置き場の直下。symlink でない通常のファイルで、
// 持ち主が自分）の時だけ door（via=discord / hand）。
// 名前が前方一致だけ・一時の unit・確かめられない・ほかの単位と混ざる → suspect（Server は全部の API を断る）。
import { execFile } from "node:child_process";
import { existsSync, fstatSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export type DoorVia = "discord" | "hand";
export type PeerOrigin =
  | { kind: "outside" }
  | { kind: "turn"; unit: string }
  | { kind: "door"; via: DoorVia; unit: string }
  | { kind: "suspect"; unit: string; reason: string }
  | { kind: "unknown"; reason: string };
export type PeerCheck = (socket: Socket) => Promise<PeerOrigin>;

// 口の unit の名前（コードの定数）。完全一致だけを見る。
export const DOOR_UNITS: Readonly<Record<string, DoorVia>> = {
  "self-agent-next-discord.service": "discord",
  "self-agent-next-hand.service": "hand",
};
// 名前の頭がこれなら、完全一致でない物は suspect（前方一致だけ・下の cgroup・別の型の unit）
const DOOR_STEMS = ["self-agent-next-discord", "self-agent-next-hand"];

// unit の性質（systemctl --user show の Transient・FragmentPath・DropInPaths・ActiveState・ControlGroup）。
export type UnitProps = { transient: string; fragmentPath: string; dropInPaths: string; activeState: string; controlGroup: string };
// unit ファイルの lstat の要る所だけ。
export type FileInfo = { regular: boolean; uid: number };

// 差し替えられる口（テスト）。
export type PeerIo = {
  ss(): Promise<string>;                       // `ss -H -x -p` の stdout。走らない・時間切れは投げる
  readlink(path: string): string;              // 投げてよい
  readFile(path: string): string;              // 投げてよい
  unit?(name: string): Promise<UnitProps>;     // 無い・投げた → 口の unit を確かめられない（suspect）
  lstat?(path: string): FileInfo;              // unit ファイル（symlink を辿らない）。無い・投げた → suspect
};

// unitDir = 入れた unit ファイルの置き場（`${XDG_CONFIG_HOME:-~/.config}/systemd/user`）。FragmentPath はこの直下の同じ名前に限る。
// uid = unit ファイルの持ち主として認める uid（既定は自分）。
export type PeerOptions = { unitDir: string; uid?: number; memo?: Map<string, PeerOrigin> };

const SS_PATHS = ["/usr/bin/ss", "/usr/sbin/ss", "/bin/ss", "/sbin/ss"];
const SYSTEMCTL_PATHS = ["/usr/bin/systemctl", "/bin/systemctl"];
const SS_TIMEOUT_MS = 2000;
const MEMO_MAX = 64;   // pid と開始時刻で覚える数（超えたら忘れる）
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

// cgroup v2 の行（0::）の道。無ければ null。
export function cgroupPathOf(cgroup: string): string | null {
  for (const line of cgroup.split("\n")) if (line.startsWith("0::")) return line.slice(3);
  return null;
}

// cgroup v2 の行（0::）の最後の単位。無ければ null。
export function lastUnitOf(cgroup: string): string | null {
  for (const line of cgroup.split("\n")) {
    if (!line.startsWith("0::")) continue;
    const segs = line.slice(3).split("/").filter((x) => x !== "");
    return segs.at(-1) ?? null;
  }
  return null;
}

// 口の unit の名前で見る。完全一致 → { door }、口の名前の頭を持つ単位がどこかに在る → { suspect }、無い → null。
export function doorOf(cgroup: string): { door: DoorVia; unit: string } | { suspect: string } | null {
  const last = lastUnitOf(cgroup);
  if (last !== null && Object.hasOwn(DOOR_UNITS, last)) return { door: DOOR_UNITS[last]!, unit: last };
  for (const line of cgroup.split("\n")) {
    const i = line.indexOf(":", line.indexOf(":") + 1);
    if (i < 0) continue;
    for (const seg of line.slice(i + 1).split("/")) if (DOOR_STEMS.some((st) => seg.startsWith(st))) return { suspect: seg };
  }
  return null;
}

// /proc/<pid>/stat の開始時刻（22 番目。名前の ) の後ろから数える）。読めなければ null。
function startTimeOf(pid: number, io: PeerIo): string | null {
  try {
    const stat = io.readFile(`/proc/${pid}/stat`);
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const v = rest[19];
    return v && /^\d+$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

// 口の unit を確かめる（Transient=no・FragmentPath が置き場の直下の同じ名前）。pid と開始時刻と unit で覚える（m1 §5.5 の 5）。
async function checkDoor(pid: number, door: DoorVia, unit: string, cgPath: string | null, io: PeerIo, o: PeerOptions): Promise<PeerOrigin> {
  const start = startTimeOf(pid, io);
  const key = start === null ? null : `${pid}:${start}:${unit}:${cgPath}`;
  const hit = key === null ? undefined : o.memo?.get(key);
  if (hit) return hit;
  let out: PeerOrigin;
  if (!io.unit) {
    out = { kind: "suspect", unit, reason: "unit を確かめられない" };
  } else {
    try {
      const p = await io.unit(unit);
      if (p.transient !== "no") out = { kind: "suspect", unit, reason: "一時の unit" };
      else if (p.fragmentPath !== join(o.unitDir, unit)) out = { kind: "suspect", unit, reason: "入れた unit ファイルでない" };
      else if (p.dropInPaths.trim() !== "") out = { kind: "suspect", unit, reason: "drop-in が在る" };
      else if (p.activeState !== "active") out = { kind: "suspect", unit, reason: "unit が動いていない" };
      else if (cgPath === null || p.controlGroup === "" || p.controlGroup !== cgPath) out = { kind: "suspect", unit, reason: "cgroup が unit の物と違う" };
      else {
        if (!io.lstat) throw new Error("lstat が無い");
        const f = io.lstat(p.fragmentPath);
        if (!f.regular) out = { kind: "suspect", unit, reason: "unit ファイルが通常のファイルでない（symlink など）" };
        else if (f.uid !== (o.uid ?? process.getuid?.() ?? -1)) out = { kind: "suspect", unit, reason: "unit ファイルの持ち主が自分でない" };
        else out = { kind: "door", via: door, unit };
      }
    } catch {
      out = { kind: "suspect", unit, reason: "unit を確かめられない" };
    }
  }
  // 確かめられなかった（systemctl が走らない・時間切れ）時は覚えない（次の要求で確かめ直す）
  if (key !== null && o.memo && !(out.kind === "suspect" && out.reason === "unit を確かめられない")) {
    if (o.memo.size >= MEMO_MAX) o.memo.clear();
    o.memo.set(key, out);
  }
  return out;
}

export function defaultUnitDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "systemd", "user");
}

// 自分の側（Server が受けた繋がり）の inode から、相手を判定する。
export async function originOf(ino: string, io: PeerIo, o: PeerOptions = { unitDir: defaultUnitDir() }): Promise<PeerOrigin> {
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
  const cgroups: [number, string][] = [];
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
    cgroups.push([pid, cg]);
  }
  if (unreadable) return { kind: "unknown", reason: "相手の cgroup を読めない" };
  // 口の unit: 持ち主の全部が同じ口の unit で、確かめられた時だけ door。1 つでも疑わしい・混ざる → suspect
  const found: PeerOrigin[] = [];
  for (const [pid, cg] of cgroups) {
    const d = doorOf(cg);
    if (d === null) found.push({ kind: "outside" });
    else if ("suspect" in d) found.push({ kind: "suspect", unit: d.suspect, reason: "unit 名が前方一致だけ" });
    else found.push(await checkDoor(pid, d.door, d.unit, cgroupPathOf(cg), io, o));
  }
  const bad = found.find((f) => f.kind === "suspect");
  if (bad) return bad;
  const doors = found.filter((f): f is Extract<PeerOrigin, { kind: "door" }> => f.kind === "door");
  if (doors.length === 0) return { kind: "outside" };
  if (doors.length !== found.length || new Set(doors.map((d) => d.unit)).size !== 1) return { kind: "suspect", unit: doors[0]!.unit, reason: "相手が口の unit とほかに混ざる" };
  return doors[0]!;
}

function findSs(): string | null {
  return SS_PATHS.find((p) => existsSync(p)) ?? null;
}

export function findSystemctl(): string | null {
  return SYSTEMCTL_PATHS.find((p) => existsSync(p)) ?? null;
}

// `systemctl --user show` の出力（鍵=値 の行）から Transient・FragmentPath を読む。
export function parseUnitProps(out: string): UnitProps {
  const v: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) v[line.slice(0, i)] = line.slice(i + 1);
  }
  for (const k of ["Transient", "FragmentPath", "DropInPaths", "ActiveState", "ControlGroup"]) if (v[k] === undefined) throw new Error("unit の性質が読めない");
  return { transient: v.Transient!, fragmentPath: v.FragmentPath!, dropInPaths: v.DropInPaths!, activeState: v.ActiveState!, controlGroup: v.ControlGroup! };
}

// 本物の io。ss・systemctl は絶対パスで、引数は固定、シェルを通さず、2 秒で切る。
export function realPeerIo(ssPath: string | null = findSs(), systemctlPath: string | null = findSystemctl()): PeerIo {
  return {
    unit: (name) =>
      new Promise((resolve, reject) => {
        if (!systemctlPath) return reject(new Error("systemctl が無い"));
        execFile(systemctlPath, ["--user", "show", "-p", "Transient", "-p", "FragmentPath", "-p", "DropInPaths", "-p", "ActiveState", "-p", "ControlGroup", "--", name], { encoding: "utf8", timeout: SS_TIMEOUT_MS }, (err, stdout) => {
          if (err) return reject(err);
          try {
            resolve(parseUnitProps(stdout));
          } catch (e) {
            reject(e);
          }
        });
      }),
    ss: () =>
      new Promise((resolve, reject) => {
        if (!ssPath) return reject(new Error("ss が無い"));
        execFile(ssPath, ["-H", "-x", "-p"], { encoding: "utf8", timeout: SS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
          if (err) return reject(err);
          resolve(stdout);
        });
      }),
    readlink: (p) => readlinkSync(p),
    lstat: (p) => {
      const st = lstatSync(p);
      return { regular: st.isFile(), uid: st.uid };
    },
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

export function createPeerCheck(io: PeerIo = realPeerIo(), unitDir: string = defaultUnitDir()): PeerCheck {
  const ss = coalesce(() => io.ss());
  const shared: PeerIo = { ...io, ss };
  const o: PeerOptions = { unitDir, memo: new Map() };
  return async (socket) => {
    const ino = socketIno(socket);
    if (ino === null) return { kind: "unknown", reason: "繋がりの fd が取れない" };
    return originOf(ino, shared, o);
  };
}

// 既定: Linux なら本物、ほかは null（印だけで断る）。ほかの OS では起動時に 1 行残す。
export function defaultPeerCheck(platform: string = process.platform, log: (s: string) => void = console.log): PeerCheck | null {
  if (platform === "linux") return createPeerCheck();
  log(`http: ${platform} では要求元の cgroup を確かめない（印 X-San-Turn だけで断る）`);
  return null;
}
