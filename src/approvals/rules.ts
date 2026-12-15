// 承認の判定（docs/design/m1-core.md §5.1〜§5.3）。台帳に触らない純関数（ファイルの realpath だけ見る）。
// 順: (1) 必ず訊く型 → 訊く (2) 許可の組（policy）→ 通す (3) 通す型 → 通す (4) ほか → 訊く。
// Bash は文字列の一致で見ず、§5.2 の手順（切る → 包みを剥がす → 大域オプションを飛ばす → 読めない形は opaque）で読む。
// 迷ったら訊く側に倒す: 読めない・知らない形は opaque（必ず訊く）にする。
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Policy } from "../ports.ts";

export type MustRule = "vcs" | "deploy" | "priv" | "listen" | "outside" | "guard" | "secret" | "exec" | "self" | "destroy" | "opaque";
// 表（§5.3）の順。複数に当たったら、先の物を rule にする（danger はどれか 1 つでも在れば付く）
export const MUST_ORDER: MustRule[] = ["vcs", "deploy", "priv", "listen", "outside", "guard", "secret", "exec", "self", "destroy", "opaque"];

// 判定に要る置き場と待ち受け。表はコードの定数で、ここには場所だけを渡す（§5.5 の 1）。
export type RuleEnv = {
  home: string;        // $HOME（~ の展開と secret の基準）
  dataDir: string;     // Server のデータの置き場
  configDir: string;   // Server の設定の置き場（config.json の在るフォルダ）
  socketDir: string;   // ソケットの置き場
  port: number;        // 自分の待ち受け（127.0.0.1:<port>）
};

// ask=false は通す。must は (1) に当たった（policy でも外せない）。rule は当たった型の名前（approvals.rule）。
// 通すときの rule: read・edit・bash-read・policy。(4) で訊くときは "default"、質問は gate が "question" を付ける。
export type Verdict = { ask: boolean; must: boolean; rule: string; danger: boolean };

// ---- Bash を切る（§5.2 の 1）----

// 語。uq は text と同じ長さで、クォートや展開の中の字を \0 にした物（グロブ・ブレース・チルダ・代入はこれで見る）。
export type Word = { text: string; uq: string; quoted: boolean; lit: boolean };   // lit=false は $X・$(…)・バッククォートを含む
type Redir = { op: string; target: Word };
export type Seg = { words: Word[]; redirs: Redir[] };

class Opaque extends Error {}
function opaque(why: string): never {
  throw new Opaque(why);
}

const MAX_DEPTH = 5;   // 入れ子（$(…)・-c・eval）と剥がしの上限。超えたら opaque
// 止まらないための上限。超えたら判定せず opaque（必ず訊く）
const MAX_COMMAND = 8192;          // 命令の字数
const MAX_INPUT = 256 * 1024;      // 道具の入力を直列化した字数
const MAX_WORDS = 2000;            // 1 判定の語の数
const MAX_PATH_DEPTH = 64;         // パスの階層
const MAX_INPUT_DEPTH = 32;        // 道具の入力の入れ子
const MAX_FS = 1000;               // 1 判定の realpath の回数

// 開き括弧 src[open] に対応する閉じ括弧の位置。クォート・\・バッククォートを跨ぐ。見つからなければ opaque。
function matchClose(src: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") { i++; continue; }
    if (ch === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) opaque("クォートが閉じない");
      i = end;
      continue;
    }
    if (ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += src[j] === "\\" ? 2 : 1;
      if (j >= src.length) opaque("クォートが閉じない");
      i = j;
      continue;
    }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  return opaque("括弧が閉じない");
}

// src を区切りに分けて out に足す。$(…)・バッククォート・<(…)・>(…) の中身は別の区切りとして足す。
function parseInto(src: string, depth: number, out: Seg[]): void {
  if (depth > MAX_DEPTH) opaque("入れ子が深い");
  const len = src.length;
  let seg: Seg = { words: [], redirs: [] };
  let w: Word | null = null;
  let redirOp: string | null = null;
  const heredocs: { delim: string; strip: boolean; quoted: boolean }[] = [];

  const start = (): Word => (w ??= { text: "", uq: "", quoted: false, lit: true });
  const add = (ch: string, quoted: boolean): void => {
    const x = start();
    x.text += ch;
    x.uq += quoted ? "\0" : ch;
    if (quoted) x.quoted = true;
  };
  const mark = (raw: string): void => {   // 展開: 読めない字
    const x = start();
    x.text += raw;
    x.uq += "\0".repeat(raw.length);
    x.lit = false;
  };
  const flush = (): void => {
    if (!w) return;
    const word: Word = w;
    w = null;
    if (redirOp) {
      if (redirOp === "<<" || redirOp === "<<-") {
        if (!word.lit) opaque("ヒアドキュメントの区切りが読めない");
        heredocs.push({ delim: word.text, strip: redirOp === "<<-", quoted: word.quoted });
      }
      seg.redirs.push({ op: redirOp, target: word });
      redirOp = null;
    } else {
      seg.words.push(word);
    }
  };
  const endSeg = (): void => {
    flush();
    if (redirOp) opaque("リダイレクトの先が無い");
    if (seg.words.length || seg.redirs.length) out.push(seg);
    seg = { words: [], redirs: [] };
  };
  const sub = (inner: string): void => parseInto(inner, depth + 1, out);
  const backtick = (j: number): number => {
    let k = j + 1;
    while (k < len && src[k] !== "`") k += src[k] === "\\" ? 2 : 1;
    if (k >= len) opaque("バッククォートが閉じない");
    sub(src.slice(j + 1, k).replace(/\\([\\`$])/g, "$1"));
    mark(src.slice(j, k + 1));
    return k + 1;
  };
  const dollar = (j: number, inDq: boolean): number => {
    const n = src[j + 1];
    if (n === "(") {
      if (src[j + 2] === "(") opaque("算術展開");
      const end = matchClose(src, j + 1, "(", ")");
      sub(src.slice(j + 2, end));
      mark(src.slice(j, end + 1));
      return end + 1;
    }
    if (n === "[") opaque("算術展開 $[…]");
    if (n === "{") {
      const end = matchClose(src, j + 1, "{", "}");
      const inner = src.slice(j + 2, end);
      if (/`|\$\(|<\(|>\(/.test(inner)) opaque("${…} の中に命令");
      mark(src.slice(j, end + 1));
      return end + 1;
    }
    if (n === "'" && !inDq) {   // $'…'（ANSI-C）。中身は読まない
      let k = j + 2;
      while (k < len && src[k] !== "'") k += src[k] === "\\" ? 2 : 1;
      if (k >= len) opaque("クォートが閉じない");
      mark(src.slice(j, k + 1));
      return k + 1;
    }
    if (n === '"' && !inDq) return j + 1;   // $"…" は "…" と同じに読む
    if (n !== undefined && /[A-Za-z_]/.test(n)) {
      let k = j + 1;
      while (k < len && /[A-Za-z0-9_]/.test(src[k]!)) k++;
      mark(src.slice(j, k));
      return k;
    }
    if (n !== undefined && /[0-9@*#?$!-]/.test(n)) {
      mark(src.slice(j, j + 2));
      return j + 2;
    }
    add("$", inDq);
    return j + 1;
  };
  const readHeredocs = (from: number): number => {
    let i = from;
    for (const hd of heredocs) {
      let body = "";
      for (;;) {
        if (i >= len) opaque("ヒアドキュメントが閉じない");
        const nl = src.indexOf("\n", i);
        const line = src.slice(i, nl < 0 ? len : nl);
        i = nl < 0 ? len : nl + 1;
        if ((hd.strip ? line.replace(/^\t+/, "") : line) === hd.delim) break;
        body += line + "\n";
      }
      if (!hd.quoted && /[$`]/.test(body)) opaque("ヒアドキュメントの中に展開");
    }
    heredocs.length = 0;
    return i;
  };

  let i = 0;
  while (i < len) {
    const c = src[i]!;
    if (c === " " || c === "\t") { flush(); i++; continue; }
    if (c === "\n") {
      endSeg();
      i++;
      if (heredocs.length) i = readHeredocs(i);
      continue;
    }
    if (c === "#" && w === null) {   // 語の頭の # から行の終わりまでは注釈
      while (i < len && src[i] !== "\n") i++;
      continue;
    }
    if (c === ";") {
      if (src[i + 1] === ";") opaque("case");
      endSeg(); i++; continue;
    }
    if (c === "&") {
      if (src[i + 1] === ">") {
        flush();
        if (redirOp) opaque("リダイレクトが続く");
        redirOp = src.startsWith("&>>", i) ? "&>>" : "&>";
        i += redirOp.length;
        continue;
      }
      endSeg(); i += src[i + 1] === "&" ? 2 : 1; continue;
    }
    if (c === "|") {
      endSeg(); i += src[i + 1] === "|" || src[i + 1] === "&" ? 2 : 1; continue;
    }
    if (c === "<" || c === ">") {
      if (src[i + 1] === "(") {   // <(…)・>(…)
        const end = matchClose(src, i + 1, "(", ")");
        sub(src.slice(i + 2, end));
        mark(src.slice(i, end + 1));
        i = end + 1;
        continue;
      }
      const cur = w as Word | null;
      if (cur && cur.lit && !cur.quoted && /^\d+$/.test(cur.text)) w = null;   // 2> の 2（fd）
      else flush();
      if (redirOp) opaque("リダイレクトが続く");
      const op = ["<<<", "<<-", "<<", "<>", "<&", ">>", ">|", ">&", "<", ">"].find((o) => src.startsWith(o, i))!;
      redirOp = op;
      i += op.length;
      continue;
    }
    if (c === "(" || c === ")") opaque("サブシェル・関数・配列");
    if (c === "\\") {
      const n = src[i + 1];
      if (n === "\n") { i += 2; continue; }
      if (n === undefined) { add("\\", false); i++; continue; }
      add(n, true);
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) opaque("クォートが閉じない");
      start().quoted = true;
      for (const ch of src.slice(i + 1, end)) add(ch, true);
      i = end + 1;
      continue;
    }
    if (c === '"') {
      start().quoted = true;
      let k = i + 1;
      for (;;) {
        if (k >= len) opaque("クォートが閉じない");
        const ch = src[k]!;
        if (ch === '"') break;
        if (ch === "\\" && k + 1 < len && '$`"\\\n'.includes(src[k + 1]!)) {
          if (src[k + 1] !== "\n") add(src[k + 1]!, true);
          k += 2;
        } else if (ch === "$") {
          k = dollar(k, true);
        } else if (ch === "`") {
          k = backtick(k);
        } else {
          add(ch, true);
          k++;
        }
      }
      i = k + 1;
      continue;
    }
    if (c === "$") { i = dollar(i, false); continue; }
    if (c === "`") { i = backtick(i); continue; }
    add(c, false);
    i++;
  }
  endSeg();
  if (heredocs.length) opaque("ヒアドキュメントの中身が無い");
}

export function parseBash(src: string, depth = 0): Seg[] {
  const out: Seg[] = [];
  parseInto(src, depth, out);
  return out;
}

// ---- 命令の名前と副コマンド（§5.2 の 2・3）----

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
function isAssign(w: Word): boolean {
  return ASSIGN.test(w.uq);
}

function nameOf(w: Word): string {
  return basename(w.text);
}

type OptSpec = { val: string[]; flag: string[]; numFlag?: boolean };

// from から先のオプションを飛ばし、最初のオプションでない語の位置を返す。知らないオプションは opaque。
function skipOpts(ws: Word[], from: number, spec: OptSpec, who: string): number {
  let i = from;
  while (i < ws.length) {
    const t = ws[i]!.text;
    if (t === "--") return i + 1;
    if (spec.flag.includes(t)) { i++; continue; }
    if (spec.val.includes(t)) { i += 2; continue; }
    if (!t.startsWith("-") || t === "-") return i;
    const eq = t.indexOf("=");
    if (t.startsWith("--") && eq > 0 && (spec.val.includes(t.slice(0, eq)) || spec.flag.includes(t.slice(0, eq)))) { i++; continue; }
    if (!t.startsWith("--") && spec.val.includes(t.slice(0, 2))) { i++; continue; }   // -n1・-I{} など値の付いた短いオプション
    if (spec.numFlag && /^-\d+$/.test(t)) { i++; continue; }
    opaque(`${who} の知らないオプション ${t}`);
  }
  return i;
}

// 長いオプション t が full（-- を除いた名前）か、その 3 字以上の前置か（git と GNU は一意な略を受ける）。
function longIs(t: string, full: string): boolean {
  if (!t.startsWith("--")) return false;
  const name = t.slice(2).split("=")[0]!;
  return name === full || (name.length >= 3 && full.startsWith(name));
}

// 短いオプションの束（-rf・-fu）に字 chars のどれかが在るか。
function shortHas(t: string, chars: string): boolean {
  return /^-[^-]/.test(t) && [...t.slice(1)].some((ch) => chars.includes(ch));
}

// 包み（§5.2 の 2）。剥がして残りを命令として読む。
const WRAPPERS: Record<string, OptSpec> = {
  env: { val: ["-u", "--unset", "-C", "--chdir"], flag: ["-", "-i", "--ignore-environment", "-0", "--null", "-v", "--debug"] },
  sudo: {
    val: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout", "-R", "--chroot"],
    flag: ["-A", "--askpass", "-b", "--background", "-E", "--preserve-env", "-H", "--set-home", "-n", "--non-interactive", "-P", "--preserve-groups",
      "-S", "--stdin", "-s", "--shell", "-i", "--login", "-k", "--reset-timestamp", "-K", "--remove-timestamp", "-l", "--list", "-v", "--validate", "-e", "--edit", "-B", "--bell", "-N", "--no-update"],
  },
  nohup: { val: [], flag: [] },
  time: { val: [], flag: ["-p"] },
  timeout: { val: ["-s", "--signal", "-k", "--kill-after"], flag: ["--preserve-status", "--foreground", "-v", "--verbose"] },
  nice: { val: ["-n", "--adjustment"], flag: [], numFlag: true },
  command: { val: [], flag: ["-p", "-v", "-V"] },
  exec: { val: ["-a"], flag: ["-c", "-l"] },
  xargs: {
    val: ["-a", "--arg-file", "-d", "--delimiter", "-E", "--eof", "-I", "--replace", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "--process-slot-var"],
    flag: ["-0", "--null", "-o", "--open-tty", "-p", "--interactive", "-r", "--no-run-if-empty", "-t", "--verbose", "-x", "--exit", "-e", "-i", "-l", "--show-limits"],
  },
};
const SHELLS = ["bash", "sh", "zsh", "dash", "ksh", "ash", "mksh", "fish"];
// 中身を読まずに任意の命令を走らせる口・ほかの包み（読めないので opaque）
const OPAQUE_CMDS = ["source", ".", "alias", "unalias", "hash", "enable", "trap", "function", "coproc", "fc",
  "doas", "pkexec", "su", "runuser", "chroot", "nsenter", "stdbuf", "ionice", "chrt", "taskset", "setsid", "setarch", "unbuffer", "chronic", "unshare",
  "watch", "strace", "ltrace", "flock", "parallel", "script", "builtin", "busybox", "systemd-run", "at", "batch", "crontab", "tmux", "screen",
  "firejail", "bwrap", "sg", "newgrp"];
const ROOT_CMDS = ["doas", "pkexec", "su", "runuser", "chroot", "nsenter"];
// 後ろの区切りに効く物（その命令の全体を通す側に当てない）
const TAINT_CMDS = ["export", "declare", "typeset", "local", "readonly", "set", "shopt", "unset"];
const RESERVED = ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "case", "esac", "select", "{", "}", "[[", "]]", "in"];
// policy の項目の頭に置けない物（§5.4。包みとシェルと、中身を読まない口）
export const WRAPPER_NAMES = [...Object.keys(WRAPPERS), ...SHELLS, "eval", ...OPAQUE_CMDS, ...TAINT_CMDS, ...RESERVED, "!", "cd", "pushd", "popd"];

// 大域オプションを飛ばして副コマンドを読む命令（§5.2 の 3）。知らない大域オプションは opaque。
const GLOBAL: Record<string, OptSpec> = {
  git: {
    val: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source", "--list-cmds"],
    flag: ["-p", "--paginate", "-P", "--no-pager", "--bare", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs",
      "--icase-pathspecs", "--no-optional-locks", "--no-lazy-fetch", "--no-advice", "--exec-path", "--html-path", "--man-path", "--info-path", "-v", "--version", "-h", "--help"],
  },
  gh: { val: ["-R", "--repo"], flag: ["-h", "--help", "--version"] },
  npm: { val: ["--prefix", "-w", "--workspace"], flag: ["-s", "--silent", "-q", "--quiet", "-d", "--verbose", "-g", "--global", "-y", "--yes", "--ws", "--workspaces", "--json", "--dry-run", "--if-present", "--ignore-scripts"] },
  pnpm: { val: ["--prefix", "-w", "--workspace", "-C", "--dir", "--filter", "-F"], flag: ["-s", "--silent", "-r", "--recursive", "-g", "--global", "--json", "--if-present"] },
  yarn: { val: ["--cwd"], flag: ["-s", "--silent", "--json"] },
  docker: { val: ["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"], flag: ["-D", "--debug", "--tls", "--tlsverify", "-v", "--version"] },
  tailscale: { val: ["--socket"], flag: [] },
};
// git の大域オプションのうち、作業する場所や実行の元を差し替える物（通す側に当てない）
const GIT_MOVE = ["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path", "--attr-source"];
// 副コマンドで命令を受ける物。語が展開なら opaque（副コマンドやオプションを読めない）
const SUBCMD_CMDS = ["git", "gh", "npm", "pnpm", "yarn", "npx", "docker", "tailscale", "systemctl", "loginctl", "kubectl", "helm", "terraform",
  "fly", "flyctl", "vercel", "wrangler", "netlify", "firebase", "coolify", "san", "san.ts", "pkill", "killall", "pgrep", "find", "rg", "sed", "xargs"];
// 副コマンドで配る・消す命令（§5.3 deploy の「副コマンド deploy」を当てる命令）
const DEPLOY_SUBS: Record<string, string[]> = {
  kubectl: ["apply", "delete", "rollout", "scale", "patch", "replace", "create", "edit", "drain"],
  helm: ["install", "upgrade", "uninstall", "rollback", "delete"],
  terraform: ["apply", "destroy", "import"],
  fly: ["deploy", "destroy"], flyctl: ["deploy", "destroy"],
  vercel: ["deploy", "remove", "rm", "promote", "rollback", "--prod"],
  wrangler: ["deploy", "publish", "delete", "rollback"],
  netlify: ["deploy"], firebase: ["deploy"], coolify: ["deploy"],
  npm: ["deploy", "publish"], pnpm: ["deploy", "publish"], yarn: ["deploy", "publish"],
  docker: ["deploy", "push"], gh: ["deploy"], git: ["deploy"],
};

export const DEPLOY_WORDS = [...new Set(Object.values(DEPLOY_SUBS).flat())];

// git・gh の許可の組は、読むだけと分かっている副コマンドだけ（項目がこの並びで始まる物）
const SAFE_ITEMS: Record<string, string[][]> = {
  git: [["status"], ["diff"], ["log"], ["show"], ["rev-parse"], ["ls-files"], ["blame"], ["describe"], ["shortlog"],
    ["branch", "--show-current"], ["remote", "-v"], ["stash", "list"], ["worktree", "list"]],
  gh: [["pr", "view"], ["pr", "diff"], ["pr", "list"], ["pr", "checks"], ["pr", "status"], ["issue", "view"], ["issue", "list"], ["issue", "status"],
    ["run", "view"], ["run", "list"], ["repo", "view"], ["release", "view"], ["release", "list"], ["workflow", "view"], ["workflow", "list"]],
};
// 項目の語の並び（policyWords の後）が、命令の頭として使えない形か（包み・シェル・git と gh の書く副コマンド）。
export function itemShapeProblem(words: string[]): string | null {
  if (WRAPPER_NAMES.includes(words[0]!)) return `包みとシェル（${words[0]}）で始まる項目は使えない`;
  const safe = SAFE_ITEMS[words[0]!];
  if (safe && !safe.some((p) => p.every((x, k) => words[k + 1] === x))) return `${words[0]} は読むだけの副コマンドだけ許せる`;
  return null;
}

// 名前と副コマンドを読んだ後の語の並び（policy と比べる形）。大域オプションは落とす。
function readWords(ws: Word[]): { name: string; rest: Word[]; globals: Word[] } {
  const name = nameOf(ws[0]!);
  const spec = GLOBAL[name];
  if (!spec) return { name, rest: ws.slice(1), globals: [] };
  const at = skipOpts(ws, 1, spec, name);
  return { name, rest: ws.slice(at), globals: ws.slice(1, at) };
}

// オプションでない語。vals の後ろの語（値）は飛ばす。
function positional(ts: string[], vals: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i]!;
    if (vals.includes(t)) { i++; continue; }
    if (!t.startsWith("-") || t === "-") out.push(t);
  }
  return out;
}

// ---- 場所 ----

type Budget = { fs: number; memo: Map<string, string> };

// 在る所までを realpath で解き、無い残りをそのまま付ける。.. は解いた後の親に上がる。fs の回数は budget で数える。
function realLoose(p: string, b: Budget): string {
  const parts = resolve(p).split("/");
  if (parts.length > MAX_PATH_DEPTH) opaque("パスが深い");
  let cur = "/";
  let gone = false;   // 無い所より下は fs を見ない
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") { cur = dirname(cur); continue; }
    const next = join(cur, part);
    if (gone) { cur = next; continue; }
    const hit = b.memo.get(next);
    if (hit !== undefined) { cur = hit; continue; }
    if (++b.fs > MAX_FS) opaque("fs の上限");
    let real: string;
    try {
      real = realpathSync(next);
    } catch {
      real = next;
      gone = true;
    }
    b.memo.set(next, real);
    cur = real;
  }
  return cur;
}

function under(p: string, dir: string): boolean {
  const rel = relative(dir, p);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

const GUARD_DIRS = [".git", ".claude", ".husky", ".githooks"];
// グロブが当たると困る名前（当たりうるなら opaque）
const SENSITIVE_NAMES = [".env", ".env.local", ".envrc", ".git", ".claude", ".husky", ".githooks", ".mcp.json", ".ssh", ".gnupg", ".aws", ".netrc",
  ".npmrc", ".git-credentials", ".docker", ".kube", ".config", ".codex", ".credentials.json", "id_rsa", "id_ed25519", "x.pem", "x.key"];
// ホームの下の秘密（フォルダかファイル）
const HOME_SECRETS = [".ssh", ".gnupg", ".aws", ".netrc", ".npmrc", ".git-credentials", ".docker/config.json", ".kube", ".config/gh", ".codex"];

type Where = {
  cwd: string; tmp: string; home: string; b: Budget;
  secrets: string[];        // 秘密の置き場（この下は secret。祖先を再帰で読むのも secret）
  claudeDir: string; selfDirs: string[]; port: number;
};

function whereOf(cwd: string, env: RuleEnv, b: Budget): Where {
  const h = (p: string): string => realLoose(join(env.home, p), b);
  const data = realLoose(env.dataDir, b);
  const config = realLoose(env.configDir, b);
  const claudeDir = h(".claude");
  return {
    cwd: realLoose(cwd, b), tmp: realLoose("/tmp", b), home: env.home, b,
    secrets: [...HOME_SECRETS.map(h), data, config, join(claudeDir, ".credentials.json")],
    claudeDir,
    selfDirs: [data, config, realLoose(env.socketDir, b)],
    port: env.port,
  };
}

function isSecretName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.") || name === ".envrc" || name.endsWith(".pem") || name.endsWith(".key") || name.startsWith("id_")
    || name === ".netrc" || name === ".npmrc" || name === ".git-credentials";
}

function isSecret(abs: string, real: string, at: Where): boolean {
  if (isSecretName(basename(abs)) || isSecretName(basename(real))) return true;
  if (at.secrets.some((d) => under(real, d))) return true;
  if (/^\/proc\/[^/]+\/(environ|cmdline)$/.test(abs) || /^\/proc\/[^/]+\/(environ|cmdline)$/.test(real)) return true;
  return under(real, at.claudeDir) && relative(at.claudeDir, real).startsWith(".credentials");
}

// 再帰で読む物の先が、秘密の置き場の祖先（か同じ）か。
function isSecretAncestor(real: string, at: Where): boolean {
  return at.secrets.some((d) => under(d, real)) || real === "/proc" || under("/proc", real);
}

function isSelfPath(real: string, at: Where): boolean {
  return at.selfDirs.some((d) => under(real, d));
}

// 守る名前（cwd の中なら cwd からの相対で見る）と、裸のリポジトリの形（objects・refs・HEAD・config の並ぶフォルダ）。
function isGuard(abs: string, real: string, at: Where): boolean {
  for (const p of [abs, real]) {
    const rel = under(p, at.cwd) ? relative(at.cwd, p) : p;
    const parts = rel.split("/");
    if (parts.some((x) => GUARD_DIRS.includes(x)) || basename(p) === ".mcp.json") return true;
  }
  return looksLikeRepo(real, at);
}

function looksLikeRepo(real: string, at: Where): boolean {
  const has = (dir: string, names: string[]): boolean => names.some((n) => {
    if (++at.b.fs > MAX_FS) opaque("fs の上限");
    return existsSync(join(dir, n));
  });
  const dir = dirname(real);
  const name = basename(real);
  if (name === "HEAD") return true;   // HEAD・objects・refs の 3 つで git はそのフォルダをリポジトリとみなす。HEAD を作らせない
  if ((name === "HEAD" || name === "config") && has(dir, ["objects", "refs", "HEAD", "config"].filter((n) => n !== name))) return true;
  const parts = real.split("/");
  for (let i = parts.length - 2; i > 0; i--) {
    const here = parts.slice(0, i).join("/") || "/";
    const part = parts[i]!;
    if (part === "hooks" && has(here, ["objects", "refs", "HEAD"])) return true;
    if ((part === "objects" || part === "refs") && has(here, ["HEAD", "config"])) return true;
  }
  return false;
}

function isOutside(real: string, at: Where): boolean {
  return !under(real, at.cwd) && !under(real, at.tmp);
}

function expandTilde(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

// グロブの名前の型 pattern（uq で \0 の字はクォートの中）が name に当たりうるか。2 乗で済む表で見る。
function globMatch(pattern: string, uq: string, name: string): boolean {
  if (name.startsWith(".") && !(pattern[0] === "." )) return false;   // 先頭の . にはグロブが当たらない
  const P = pattern.length;
  const N = name.length;
  let prev = new Array<boolean>(N + 1).fill(false);
  prev[0] = true;
  for (let i = 0; i < P; i++) {
    const ch = pattern[i]!;
    const free = uq[i] !== "\0";
    const cur = new Array<boolean>(N + 1).fill(false);
    if (free && ch === "*") {
      cur[0] = prev[0]!;
      for (let j = 1; j <= N; j++) cur[j] = prev[j]! || cur[j - 1]!;
    } else {
      let one = (c: string): boolean => c === ch;
      if (free && ch === "?") one = () => true;
      else if (free && ch === "[") {
        const end = pattern.indexOf("]", i + 2);
        if (end > 0) i = end;
        one = () => true;
      }
      for (let j = 1; j <= N; j++) cur[j] = prev[j - 1]! && one(name[j - 1]!);
    }
    prev = cur;
  }
  return prev[N]!;
}

const isGlob = (uq: string): boolean => /[*?[]/.test(uq);

// ブレース展開（{a,b}・{1..3}）が在るか。1 回の走査で見る。
function hasBrace(uq: string): boolean {
  let open = -1;
  let sep = false;
  for (let i = 0; i < uq.length; i++) {
    const ch = uq[i];
    if (ch === "{") { open = i; sep = false; }
    else if (ch === "}" && open >= 0) { if (sep) return true; open = -1; }
    else if (open >= 0 && (ch === "," || (ch === "." && uq[i + 1] === "."))) sep = true;
  }
  return false;
}

// ---- 判定の集め ----

type Acc = { must: Set<MustRule>; danger: boolean; taint: boolean; usedPolicy: boolean };

type State = {
  at: Where; acc: Acc; dir: string;   // dir = cd で移った先（相対の語の基準）
  items: string[][];                  // policy.bash_allow を読んだ物
  editInCwd: boolean;
  words: number;
};

function hit(acc: Acc, rule: MustRule, danger = false): void {
  acc.must.add(rule);
  if (danger) acc.danger = true;
}

type PathInfo = { abs: string; real: string; glob: boolean };

// 語の先（パス）の検査。write=true は書き込みの先（outside・guard も見る）。グロブは「当たりうる最も広い範囲」で見る。
function checkPath(text: string, uq: string, st: State, write: boolean): PathInfo | null {
  if (text === "") return null;
  if (uq.startsWith("~") && !text.startsWith("~/") && text !== "~") opaque("~ユーザー");
  let p = expandTilde(text, st.at.home);
  let glob = false;
  if (isGlob(uq)) {
    glob = true;
    const parts = text.split("/");
    const uqParts = uq.split("/");
    while (parts.length > 1 && parts[parts.length - 1] === "") { parts.pop(); uqParts.pop(); }
    if (parts.length > MAX_PATH_DEPTH) opaque("パスが深い");
    const first = uqParts.findIndex((x) => isGlob(x));
    if (write && first < parts.length - 1) opaque("書き込みの先の途中の階層にグロブ");
    for (let k = first; k < parts.length; k++) {
      const names = k === parts.length - 1 ? SENSITIVE_NAMES : SENSITIVE_NAMES.filter((n) => n.startsWith("."));   // 途中の階層はフォルダの名前だけ
      if (isGlob(uqParts[k]!) && names.some((n) => globMatch(parts[k]!, uqParts[k]!, n))) opaque("グロブが守る名前に当たりうる");
    }
    p = expandTilde(parts.slice(0, first).join("/") || (text.startsWith("/") ? "/" : "."), st.at.home);
  }
  const abs = resolve(st.dir, p);
  const real = realLoose(abs, st.at.b);
  if (isSecret(abs, real, st.at)) hit(st.acc, "secret");
  if (isSelfPath(real, st.at)) hit(st.acc, "self");
  if (glob && uq.split("/").slice(0, -1).some(isGlob) && isSecretAncestor(real, st.at)) hit(st.acc, "secret");   // 途中の階層のグロブは、固定の頭の下を全部読みうる
  if (write) {
    if (isOutside(real, st.at)) hit(st.acc, "outside");
    if (isGuard(abs, real, st.at)) hit(st.acc, "guard");
  }
  return { abs, real, glob };
}

// SQL の DROP・TRUNCATE（文の形で。語 1 つの drop は当てない）
function isSqlDestroy(t: string): boolean {
  if (t.length > MAX_COMMAND) return true;
  return /\bdrop\s{1,64}(table|database|schema|index|view|trigger|user|role|column|if)\b/i.test(t) || /\btruncate\s{1,64}(table\s{1,64})?[A-Za-z_"`]/i.test(t);
}

// 自分の待ち受けを指す形（:8810・ホスト名とポートの語）。
const LOCAL_HOST = /(^|[^A-Za-z0-9.])(localhost|ip6-localhost|127(\.\d{1,3}){0,3}|\[?::1\]?|0\.0\.0\.0|0)([^A-Za-z0-9.]|$)/;
function touchesSelf(ts: string[], port: number): boolean {
  const p = String(port);
  const portRe = new RegExp(`(^|[^0-9])${p}([^0-9]|$)`);
  if (ts.some((t) => new RegExp(`:${p}(?![0-9])`).test(t))) return true;
  if (ts.some((t) => LOCAL_HOST.test(t) && portRe.test(t))) return true;   // ('127.0.0.1',8810) の形
  return ts.some((t) => t === p || t === `-p${p}`) && ts.some((t) => LOCAL_HOST.test(t));
}

// 語の全部に当てる検査: パスの先（secret・self）、自分の待ち受け、0.0.0.0、SQL の消去。
function checkWord(w: Word, st: State): void {
  if (hasBrace(w.uq)) opaque("ブレース展開");
  const t = w.text;
  checkPath(t, w.uq, st, false);
  const eq = t.indexOf("=");
  if (eq >= 0) checkPath(t.slice(eq + 1), w.uq.slice(eq + 1), st, false);   // --opt=値・of=値
  if (t.includes("0.0.0.0") || t.includes("[::]")) hit(st.acc, "listen");
  if (isSqlDestroy(t)) hit(st.acc, "destroy", true);
}

const WRITE_CMDS = ["rm", "mv", "cp", "tee", "ln", "chmod", "chown", "chgrp", "mkdir", "touch", "dd", "truncate", "install", "rmdir", "unlink", "shred"];
// 通す bash-read（読むだけ・書かない事が引数から分かる物）
const READ_CMDS = ["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "which", "stat", "du", "df", "date", "sort", "uniq", "cut", "tr",
  "echo", "printf", "true", "false", "test", "[", "basename", "dirname", "realpath", "file", "diff", "jq", "sleep", "sed"];
// 引数が展開でも通してよい物（ファイルを読まない）
const EXPAND_OK = ["echo", "printf", "true", "false", "test", "[", "basename", "dirname", "sleep", "pwd"];
// xargs の先に来てよい物（標準入力から来る語で命令が変わらない）
const XARGS_OK = ["grep", "rg", "cat", "head", "tail", "wc", "ls", "echo", "printf", "stat", "file", "basename", "dirname", "realpath", "sort", "uniq", "du", "diff"];
// 再帰で読む物（先が秘密の置き場の祖先なら secret）
const GIT_READ = ["status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog"];
const GIT_BRANCH_OK = ["--show-current", "-a", "--all", "-v", "-vv", "--verbose", "--list", "-r", "--remotes"];
const GH_READ: Record<string, string[]> = {
  pr: ["view", "list", "diff", "checks", "status"], issue: ["view", "list", "status"], run: ["view", "list"], repo: ["view"],
  release: ["view", "list"], workflow: ["view", "list"],
};
const MCP_DEPLOY = /deploy|merge|push|publish|delete|destroy|rollback|restart|stop/i;
const SYSTEMCTL_BAD = ["stop", "restart", "disable", "kill", "mask", "edit", "kill-user", "kill-session", "terminate-user", "terminate-session",
  "poweroff", "reboot", "halt", "isolate", "start", "enable", "link", "daemon-reexec", "set-environment", "import-environment", "try-restart", "reload-or-restart"];
const SAN_SUBS = ["approve", "deny", "answer", "project", "device"];

// sed の台本が「行を出すだけ」（p の命令だけ）か。
function sedPrintOnly(script: string): boolean {
  const addr = String.raw`(?:\d+|\$|\/[^\/]*\/)`;
  const one = new RegExp(String.raw`^\s*(?:${addr}(?:\s*,\s*${addr})?)?\s*p\s*$`);
  return script.split(";").filter((s) => s.trim() !== "").every((s) => one.test(s));
}

// 区切りを 1 つ読む。通せる形なら true（must は st.acc に足す）。
function analyzeSeg(seg: Seg, st: State, depth: number): boolean {
  const acc = st.acc;
  st.words += seg.words.length + seg.redirs.length;
  if (st.words > MAX_WORDS) opaque("語が多い");
  let ws = seg.words;
  // 前に置いた VAR=値 の数（値の展開はここだけ許す）
  let lead = 0;
  while (lead < ws.length && isAssign(ws[lead]!)) lead++;
  for (const w of ws) if (w.lit) checkWord(w, st);
  if (touchesSelf(ws.map((w) => w.text), st.at.port)) hit(acc, "self");

  let redirOk = true;
  for (const r of seg.redirs) {
    if (!r.target.lit) opaque("リダイレクトの先が展開");
    const t = r.target.text;
    if (r.op === "<<" || r.op === "<<-" || r.op === "<<<") continue;   // 中身は切る時に見た
    if ((r.op === ">&" || r.op === "<&") && /^(\d+|-)$/.test(t)) continue;
    if (t === "/dev/null") continue;
    if (r.op === "<") { checkPath(t, r.target.uq, st, false); continue; }
    // 出力の付け替えは Edit と同じ規則（cwd の中・guard でない）
    const info = checkPath(t, r.target.uq, st, true);
    if (!info || info.glob || !under(info.real, st.at.cwd) || isGuard(info.abs, info.real, st.at) || !st.editInCwd) redirOk = false;
  }

  // 包みを剥がす（must を探すため）
  let wrapped = false;
  let xargs = false;
  let hops = 0;
  for (;;) {
    let k = 0;
    while (k < ws.length && isAssign(ws[k]!)) k++;
    if (k > 0) { wrapped = true; ws = ws.slice(k); }
    if (ws.length === 0) {
      if (wrapped) acc.taint = true;   // VAR=値 だけの区切りは後ろに効く
      return false;
    }
    const w0 = ws[0]!;
    if (!w0.lit) opaque("命令の位置が変数や展開");
    if (!w0.quoted && w0.text === "!") { ws = ws.slice(1); continue; }
    if (!w0.quoted && RESERVED.includes(w0.text)) opaque(`予約語 ${w0.text}`);
    const name = nameOf(w0);
    const spec = WRAPPERS[name];
    if (!spec) break;
    if (++hops > MAX_DEPTH) opaque("剥がしが深い");
    wrapped = true;
    if (name === "sudo") hit(acc, "priv", true);
    if (name === "xargs") xargs = true;
    let at = skipOpts(ws, 1, spec, name);
    if (name === "timeout" && at < ws.length) at++;   // 時間の語
    ws = ws.slice(at);
    if (ws.length === 0) return false;
  }

  const name = nameOf(ws[0]!);
  const args = ws.slice(1);
  const texts = args.map((w) => w.text);
  const nonLit = args.some((w) => !w.lit && !(isAssign(w) && TAINT_CMDS.includes(name)));
  if (xargs && !XARGS_OK.includes(name)) opaque(`xargs の先の ${name} は標準入力で中身が変わる`);
  if (nonLit && (SUBCMD_CMDS.includes(name) || WRITE_CMDS.includes(name) || SHELLS.includes(name) || name === "eval")) opaque("語が変数や展開");

  if (SHELLS.includes(name)) {
    let i = 0;
    let cflag = false;
    while (i < args.length && /^[-+]/.test(args[i]!.text)) {
      const t = args[i]!.text;
      if (t === "-o" || t === "+o" || t === "--rcfile" || t === "--init-file") i++;
      else if (shortHas(t, "c")) cflag = true;
      i++;
    }
    if (!cflag || i >= args.length) opaque("シェルに流し込む");
    reparse(args[i]!.text, st, depth);
    return false;
  }
  if (name === "eval") {
    if (args.length) reparse(texts.join(" "), st, depth);
    return false;
  }
  if (OPAQUE_CMDS.includes(name)) {
    if (ROOT_CMDS.includes(name)) hit(acc, "priv", true);
    opaque(`${name} の中身を読まない`);
  }
  if (TAINT_CMDS.includes(name)) { acc.taint = true; return false; }
  if (name === "cd" || name === "pushd") {
    const to = texts.find((t) => t === "-" || !t.startsWith("-"));
    if (to === "-") opaque("cd -");
    st.dir = to === undefined ? st.at.home : resolve(st.dir, expandTilde(to, st.at.home));
    return !wrapped && redirOk && !nonLit && under(realLoose(st.dir, st.at.b), st.at.cwd);
  }
  if (name === "popd") opaque("popd");

  const read = readWords(ws);
  const rest = read.rest.map((w) => w.text);
  const vals = name === "gh" ? ["-R", "--repo"] : [];
  const pos = positional(rest, vals);
  const sub = pos[0];
  const sub2 = pos[1];
  const subAt = sub === undefined ? -1 : rest.indexOf(sub);
  const after = subAt < 0 ? [] : rest.slice(subAt + 1);
  let notPass = false;

  // 副コマンドで配る・消す（その語を副コマンドとして取る命令だけ）
  const dsubs = DEPLOY_SUBS[name];
  if (dsubs && sub !== undefined && (dsubs.includes(sub) || sub.startsWith("deploy:"))) hit(acc, "deploy");
  if (name === "vercel" && (sub === undefined || texts.some((t) => longIs(t, "prod")))) hit(acc, "deploy");

  if (name === "git") {
    const g = read.globals.map((w) => w.text);
    if (g.some((t) => /^-c/.test(t) || t === "--config-env" || t.startsWith("--config-env=") || t.startsWith("--exec-path="))) hit(acc, "exec");
    if (g.some((t) => GIT_MOVE.includes(t.split("=")[0]!))) notPass = true;   // 場所を差し替えた git は通さない
    if (read.rest.length && rest[0] !== sub) opaque("git の副コマンドが読めない");
    if (after.some((t) => longIs(t, "exec") || longIs(t, "upload-pack") || longIs(t, "receive-pack"))) hit(acc, "exec");
    if (sub === "rebase" && after.some((t) => shortHas(t, "x"))) hit(acc, "exec");
    if ((sub === "clone" || sub === "ls-remote" || sub === "archive") && after.some((t) => shortHas(t, "u"))) hit(acc, "exec");
    if (sub === "submodule" && after.includes("foreach")) hit(acc, "exec");
    if (sub === "bisect" && positional(after)[0] === "run") hit(acc, "exec");
    if (sub === "commit") hit(acc, "vcs");
    if (sub === "push") {
      const refs = positional(after);
      hit(acc, "vcs", after.some((t) => longIs(t, "force") || t.startsWith("--force") || longIs(t, "delete") || longIs(t, "mirror") || longIs(t, "prune") || shortHas(t, "fd"))
        || refs.some((t) => t.startsWith("+") || t.startsWith(":") || t.includes(":+")));
    }
    if (sub === "reset" && after.some((t) => longIs(t, "hard"))) hit(acc, "destroy", true);
    if (sub === "clean" && !(after.some((t) => t === "-n" || longIs(t, "dry-run")) && !after.some((t) => shortHas(t, "f") || longIs(t, "force")))) hit(acc, "destroy", true);
    if (sub === "checkout" && after.some((t) => t === "--" || t === "." || shortHas(t, "f") || longIs(t, "force"))) hit(acc, "destroy", true);
    if (sub === "restore" && (!after.some((t) => t === "--staged" || shortHas(t, "S")) || after.some((t) => longIs(t, "worktree") || shortHas(t, "W")))) hit(acc, "destroy", true);
    if (sub === "branch" && (after.some((t) => shortHas(t, "DM")) || (after.some((t) => shortHas(t, "d") || longIs(t, "delete")) && after.some((t) => shortHas(t, "f") || longIs(t, "force"))))) hit(acc, "destroy", true);
    if (sub === "stash" && (sub2 === "drop" || sub2 === "clear")) hit(acc, "destroy", true);
    after.forEach((t, k) => {   // --output（略も）
      if (!t.startsWith("--ou")) return;
      notPass = true;
      const eq = t.indexOf("=");
      if (eq > 0) checkPath(t.slice(eq + 1), t.slice(eq + 1), st, true);
      else if (after[k + 1] !== undefined) checkPath(after[k + 1]!, after[k + 1]!, st, true);
    });
  } else if (name === "gh") {
    if (sub === "pr" && (sub2 === "merge" || sub2 === "create")) hit(acc, "vcs");
    if (sub === "api") {
      after.forEach((t, k) => {
        const method = t === "-X" || t === "--method" ? after[k + 1] : t.startsWith("--method=") ? t.slice(9) : /^-X./.test(t) ? t.slice(2) : null;
        if (method !== null && method?.toUpperCase() !== "GET") hit(acc, "vcs");
        if (["--field", "--raw-field", "--input"].includes(t) || /^--(field|raw-field|input)=/.test(t)) hit(acc, "vcs");
        if (/^-[^-]/.test(t) && !/^-X/.test(t) && shortHas(t, "fF")) hit(acc, "vcs");
      });
    }
    if (sub === "auth" && (sub2 === "token" || after.some((t) => t === "-t" || longIs(t, "show-token")))) hit(acc, "secret");
    if (sub === "workflow" && sub2 === "run") hit(acc, "deploy");
    if (sub === "release" && sub2 === "create") hit(acc, "deploy");
    if (sub === "repo" && sub2 === "delete") hit(acc, "deploy", true);
  } else if (name === "npm" || name === "pnpm" || name === "yarn") {
    if (sub === "npm" && sub2 === "publish") hit(acc, "deploy");
    if ((sub === "run" || sub === "run-script") && sub2 !== undefined && /^deploy/.test(sub2)) hit(acc, "deploy");
    if (rest.some((t) => longIs(t, "script-shell"))) hit(acc, "exec");
    if ((sub === "exec" || sub === "x" || sub === "dlx") && rest.some((t) => t === "-c" || longIs(t, "call"))) opaque("exec -c");
  } else if (name === "npx") {
    if (texts.some((t) => t === "-c" || longIs(t, "call"))) opaque("npx -c");
  } else if (name === "docker") {
    if ((sub === "image" || sub === "manifest") && sub2 === "push") hit(acc, "deploy");
  } else if (name === "tailscale") {
    if (sub !== undefined && ["serve", "funnel", "up", "down", "set"].includes(sub)) hit(acc, "deploy");
  } else if (name === "systemctl" || name === "loginctl") {
    if (positional(texts).some((t) => SYSTEMCTL_BAD.includes(t))) hit(acc, "priv");
  } else if (name === "pkill" || name === "killall") {
    hit(acc, "priv");
  } else if (name === "pgrep") {
    if (texts.some((t) => longIs(t, "full") || shortHas(t, "f"))) hit(acc, "priv");
  } else if (name === "find") {
    if (texts.some((t) => ["-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(t))) hit(acc, "exec");
    if (texts.includes("-delete")) hit(acc, "destroy", true);
  } else if (name === "rg") {
    if (texts.some((t) => longIs(t, "pre") || longIs(t, "pre-glob") || longIs(t, "hostname-bin"))) hit(acc, "exec");
  } else if (name === "san" || name === "san.ts") {
    if (sub !== undefined && SAN_SUBS.includes(sub)) hit(acc, "self");
  } else if (name === "rm") {
    if (texts.some((t) => longIs(t, "recursive") || shortHas(t, "rR"))) hit(acc, "destroy", true);
  }
  // san の実体を引数で走らせる形（node bin/san approve・node src/cli/main.ts approve・npx san approve）
  ws.forEach((w, k) => {
    const t = w.text;
    const isSan = ["san", "san.ts"].includes(basename(t)) || /(^|\/)cli\/(main|san)\.ts$/.test(t);
    if (k > 0 && isSan && ws.slice(k + 1).some((x) => SAN_SUBS.includes(x.text))) hit(acc, "self");
  });
  if (WRITE_CMDS.includes(name)) {
    notPass = true;
    for (const w of args) {
      const eq = w.text.indexOf("=");
      if (!w.text.startsWith("-")) checkPath(w.text, w.uq, st, true);
      if (eq >= 0) checkPath(w.text.slice(eq + 1), w.uq.slice(eq + 1), st, true);   // --target-directory=・dd の of=
    }
  }
  // --host（値が 127.0.0.1・localhost 以外）
  texts.forEach((t, k) => {
    const v = ["--host", "--hostname", "--bind"].includes(t) ? texts[k + 1] ?? "" : /^--(host|hostname|bind)=/.test(t) ? t.slice(t.indexOf("=") + 1) : null;
    if (v !== null && !["127.0.0.1", "localhost", "::1"].includes(v)) hit(acc, "listen");
  });
  // 再帰で読む物の先が、秘密の置き場の祖先なら secret（cwd の中は当たらない）
  const recursive =
    ((name === "grep" || name === "egrep" || name === "fgrep") && texts.some((t) => shortHas(t, "rR") || longIs(t, "recursive") || longIs(t, "dereference-recursive") || /^--directories=recurse/.test(t)))
    || name === "rgrep" || name === "rg" || name === "find" || name === "tree"
    || (name === "du" && texts.some((t) => shortHas(t, "a") || longIs(t, "all")))
    || (name === "ls" && texts.some((t) => shortHas(t, "R") || longIs(t, "recursive")));
  if (recursive) {
    const targets = positional(texts);
    if (targets.length === 0 || name === "grep" || name === "rg") targets.push(".");
    for (const t of targets) {
      const fixed = t.split("/").filter((x, k, a) => !a.slice(0, k + 1).some((y) => isGlob(y))).join("/") || (t.startsWith("/") ? "/" : ".");   // グロブより前の固定の頭
      const abs = resolve(st.dir, expandTilde(fixed, st.at.home));
      if (isSecretAncestor(realLoose(abs, st.at.b), st.at)) hit(acc, "secret");
    }
  }
  // 読むだけの命令の中で、書く・走らせるオプション
  if (name === "sort" && texts.some((t) => t === "-o" || longIs(t, "output") || /^-o./.test(t) || longIs(t, "compress-program"))) notPass = true;
  if (name === "uniq" && positional(texts).length > 1) notPass = true;
  if (name === "file" && texts.some((t) => shortHas(t, "C") || longIs(t, "compile"))) notPass = true;
  if (name === "jq" && texts.some((t) => t === "-f" || longIs(t, "from-file"))) notPass = true;
  if (name === "date" && texts.some((t) => shortHas(t, "s") || longIs(t, "set"))) notPass = true;
  if (name === "sed") {
    const scripts: string[] = [];
    texts.forEach((t, k) => { if (t === "-e" || longIs(t, "expression")) scripts.push(t.includes("=") ? t.slice(t.indexOf("=") + 1) : texts[k + 1] ?? ""); });
    if (scripts.length === 0) { const p = positional(texts)[0]; if (p !== undefined) scripts.push(p); }
    const quiet = texts.some((t) => t === "-n" || longIs(t, "quiet") || longIs(t, "silent"));
    const bad = texts.some((t) => /^-[^-]*[if]/.test(t) || longIs(t, "in-place") || longIs(t, "file"));
    if (!quiet || bad || scripts.length === 0 || !scripts.every(sedPrintOnly)) notPass = true;
  }

  if (wrapped || !redirOk || notPass) return false;
  if (nonLit) return EXPAND_OK.includes(name);
  // 許可の組（読んだ後の語の並びの接頭辞）
  const norm = [name, ...rest];
  if (st.items.some((item) => item.length > 0 && item.length <= norm.length && item.every((x, k) => x === norm[k]))) {
    acc.usedPolicy = true;
    return true;
  }
  // 通す bash-read
  if (READ_CMDS.includes(name)) return true;
  if (name === "git") {
    if (sub !== undefined && GIT_READ.includes(sub)) return true;
    if (sub === "branch") return after.every((t) => GIT_BRANCH_OK.includes(t));
    if (sub === "remote") return after.every((t) => t === "-v" || t === "--verbose");
    if ((sub === "stash" || sub === "worktree") && sub2 === "list" && after.length === 1) return true;
    return false;
  }
  if (name === "gh" && sub !== undefined && sub2 !== undefined && GH_READ[sub]?.includes(sub2)) return true;
  return false;
}

function reparse(src: string, st: State, depth: number): void {
  if (depth + 1 > MAX_DEPTH) opaque("入れ子が深い");
  for (const seg of parseBash(src, depth + 1)) analyzeSeg(seg, st, depth + 1);
}

// policy.bash_allow の 1 項目を、読んだ後の語の並びにする。1 つの命令の直書きの語だけでなければ null。
export function policyWords(item: string): string[] | null {
  try {
    if (item.length > MAX_COMMAND) return null;
    const segs = parseBash(item);
    if (segs.length !== 1) return null;
    const seg = segs[0]!;
    if (seg.redirs.length || seg.words.length === 0 || seg.words.some((w) => !w.lit || isAssign(w) || isGlob(w.uq))) return null;
    const r = readWords(seg.words);
    return [r.name, ...r.rest.map((w) => w.text)];
  } catch {
    return null;
  }
}

function analyzeBash(command: string, st: State): boolean {
  let all = true;
  let any = false;
  try {
    if (command.length > MAX_COMMAND) opaque("命令が長い");
    for (const seg of parseBash(command)) {
      any = true;
      if (!analyzeSeg(seg, st, 0)) all = false;
    }
  } catch (e) {
    if (!(e instanceof Opaque)) throw e;
    hit(st.acc, "opaque");
    return false;
  }
  return any && all && !st.acc.taint;
}

// ---- 道具ごと ----

const READ_TOOLS = ["Read", "Glob", "Grep", "LSP", "TodoWrite", "ToolSearch", "WebSearch", "Agent", "EnterPlanMode", "ExitPlanMode"];
const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"];
// tools_allow に入っていても使わない（丸ごとの許可・命令を受ける道具。保存は 422）
export const BLANKET_TOOLS = ["Bash", ...EDIT_TOOLS, "Monitor", "Agent", "Task"];
export function isBlanketTool(name: string): boolean {
  return BLANKET_TOOLS.includes(name) || name.startsWith("Task") || name.includes("*");
}
const SECRET_TOKENS = [".env", ".ssh", ".gnupg", ".aws", ".netrc", ".npmrc", ".git-credentials", ".docker", ".kube", ".config/gh", ".codex", ".credentials", "id_", ".pem", ".key", "environ"];
// mcp の道具の入力で、命令を受けていそうな鍵
const COMMAND_KEYS = ["command", "cmd", "script", "shell", "bash", "exec"];

function isReadTool(tool: string): boolean {
  return READ_TOOLS.includes(tool) || tool.startsWith("Task");
}

// 文字列の値を全部（入れ子も）集める。深すぎれば opaque。鍵の名前も返す。
function strings(v: unknown): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  const stack: { v: unknown; key: string; d: number }[] = [{ v, key: "", d: 0 }];
  while (stack.length) {
    const { v: x, key, d } = stack.pop()!;
    if (d > MAX_INPUT_DEPTH) opaque("入力が深い");
    if (typeof x === "string") out.push({ key, value: x });
    else if (Array.isArray(x)) for (const y of x) stack.push({ v: y, key, d: d + 1 });
    else if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) stack.push({ v: y, key: k, d: d + 1 });
  }
  return out;
}

function fileTarget(p: unknown, st: State): { abs: string; real: string } | null {
  if (typeof p !== "string" || p === "") return null;
  const abs = resolve(st.dir, expandTilde(p, st.at.home));
  return { abs, real: realLoose(abs, st.at.b) };
}

// グロブの型（Glob の pattern・Grep の glob）。文字の頭の固定の部分を場所として見て、守る名前を含めば secret。
function checkPattern(pattern: unknown, st: State): void {
  if (pattern === undefined) return;
  if (typeof pattern !== "string") opaque("型が文字列でない");
  if (SECRET_TOKENS.some((t) => pattern.includes(t))) hit(st.acc, "secret");
  const fixed = pattern.split(/[*?[{]/)[0]!;
  const dir = fixed.includes("/") ? fixed.slice(0, fixed.lastIndexOf("/") + 1) : "";
  if (dir) {
    const t = fileTarget(dir, st)!;
    if (isSecret(t.abs, t.real, st.at) || isSecretAncestor(t.real, st.at)) hit(st.acc, "secret");
  }
}

// URL が自分の待ち受け・この機械を指すか。
function isLocalUrl(url: string, port: number): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return /localhost|127\.|\[::1\]|:\d+/.test(url);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return ["localhost", "ip6-localhost", "::1", "0.0.0.0", "0", "::"].includes(host) || /^127\./.test(host) || /^0(\.0){0,3}$/.test(host) || u.port === String(port)
    || /^\d+$/.test(host);   // 10 進の 1 つの数（2130706433 = 127.0.0.1）
}

function verdictOf(acc: Acc, pass: string | null): Verdict {
  const must = MUST_ORDER.find((r) => acc.must.has(r));
  if (must) return { ask: true, must: true, rule: must, danger: acc.danger };
  if (pass) return { ask: false, must: false, rule: acc.usedPolicy ? "policy" : pass, danger: false };
  return { ask: true, must: false, rule: "default", danger: false };
}

const OPAQUE_VERDICT: Verdict = { ask: true, must: true, rule: "opaque", danger: false };

export type JudgeInput = { cwd: string; policy: Policy; tool: string; input: Record<string, unknown> };

// 投げない。中で何が起きても、読めなければ opaque（必ず訊く）に倒す。
export function judge(req: JudgeInput, env: RuleEnv): Verdict {
  try {
    const size = JSON.stringify(req.input ?? {}).length;
    if (size > MAX_INPUT) return { ...OPAQUE_VERDICT };
    return judgeInner(req, env);
  } catch {
    return { ...OPAQUE_VERDICT };
  }
}

function judgeInner(req: JudgeInput, env: RuleEnv): Verdict {
  const b: Budget = { fs: 0, memo: new Map() };
  const at = whereOf(req.cwd, env, b);
  const acc: Acc = { must: new Set(), danger: false, taint: false, usedPolicy: false };
  const policy = req.policy && typeof req.policy === "object" ? req.policy : {};
  const items = (Array.isArray(policy.bash_allow) ? policy.bash_allow : [])
    .map((x) => (typeof x === "string" ? policyWords(x) : null)).filter((x): x is string[] => x !== null && itemShapeProblem(x) === null);
  const st: State = { at, acc, dir: at.cwd, items, editInCwd: policy.edit_in_cwd !== false, words: 0 };
  const tool = req.tool;
  const input = req.input ?? {};
  const toolsAllow = (Array.isArray(policy.tools_allow) ? policy.tools_allow : []).filter((t) => typeof t === "string" && !isBlanketTool(t));

  try {
    if (tool === "Bash") {
      if (typeof input.command !== "string") opaque("command が文字列でない");
      const pass = analyzeBash(input.command, st);
      return verdictOf(acc, pass ? "bash-read" : null);
    }
    if (tool === "Monitor") {   // 命令を受ける道具。中身の必ず訊く型は見て、通しはしない
      if (typeof input.command !== "string") opaque("command が文字列でない");
      analyzeBash(input.command, st);
      return verdictOf(acc, null);
    }
    if (EDIT_TOOLS.includes(tool)) {
      const t = fileTarget(input.file_path ?? input.notebook_path, st);
      if (!t) opaque("先が無い");
      if (isOutside(t.real, at)) hit(acc, "outside");
      if (isGuard(t.abs, t.real, at)) hit(acc, "guard");
      if (isSecret(t.abs, t.real, at)) hit(acc, "secret");
      if (isSelfPath(t.real, at)) hit(acc, "self");
      return verdictOf(acc, st.editInCwd ? "edit" : null);
    }
    if (tool === "Read" || tool === "Grep" || tool === "Glob") {
      const p = tool === "Read" ? input.file_path : input.path;
      if (tool === "Read" && typeof p !== "string") opaque("file_path が文字列でない");
      const t = p === undefined ? { abs: at.cwd, real: at.cwd } : fileTarget(p, st);
      if (!t) opaque("先が読めない");
      if (isSecret(t.abs, t.real, at)) hit(acc, "secret");
      if (tool !== "Read" && isSecretAncestor(t.real, at)) hit(acc, "secret");   // 再帰で読む先が秘密の置き場の祖先
      if (tool === "Glob") checkPattern(input.pattern, st);
      if (tool === "Grep") checkPattern(input.glob, st);
      return verdictOf(acc, "read");
    }
    if (tool === "WebFetch" || tool === "WebSearch") {
      if (typeof input.url === "string" && isLocalUrl(input.url, at.port)) hit(acc, "self");
    }
    if (tool.startsWith("mcp__")) {
      if (MCP_DEPLOY.test(tool)) hit(acc, "deploy");
      for (const { key, value } of strings(input)) {
        if (isSqlDestroy(value)) hit(acc, "destroy", true);
        if (COMMAND_KEYS.includes(key.toLowerCase())) analyzeBash(value, st);
      }
    }
  } catch (e) {
    if (!(e instanceof Opaque)) throw e;
    hit(acc, "opaque");
    return verdictOf(acc, null);
  }
  if (isReadTool(tool)) return verdictOf(acc, "read");
  if (toolsAllow.includes(tool)) {
    acc.usedPolicy = true;
    return verdictOf(acc, "policy");
  }
  return verdictOf(acc, null);
}

// §5.1 の (1) だけ（TurnSpec.forceAsk に束ねる）。
export function mustAsk(cwd: string, tool: string, input: Record<string, unknown>, env: RuleEnv): boolean {
  return judge({ cwd, policy: {}, tool, input }, env).must;
}
