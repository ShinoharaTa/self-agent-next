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
// 中身を読まずに任意の命令を走らせる口（読めないので opaque）。doas などは sudo と同じく priv・危険も付ける
const OPAQUE_CMDS = ["source", ".", "alias", "unalias", "hash", "enable", "trap", "function", "coproc", "fc",
  "doas", "pkexec", "su", "runuser", "stdbuf", "ionice", "chrt", "taskset", "setsid", "unbuffer", "watch", "strace", "ltrace", "flock", "parallel", "script", "builtin", "busybox"];
const ROOT_CMDS = ["doas", "pkexec", "su", "runuser"];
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

// 名前と副コマンドを読んだ後の語の並び（policy と比べる形）。大域オプションは落とす。
function readWords(ws: Word[]): { name: string; rest: Word[]; globals: Word[] } {
  const name = nameOf(ws[0]!);
  const spec = GLOBAL[name];
  if (!spec) return { name, rest: ws.slice(1), globals: [] };
  const at = skipOpts(ws, 1, spec, name);
  return { name, rest: ws.slice(at), globals: ws.slice(1, at) };
}

function nonOpts(ws: Word[]): string[] {
  return ws.filter((w) => !w.text.startsWith("-")).map((w) => w.text);
}

// 短いオプションの束（-rf・-fu）に字 ch が在るか。
function shortHas(t: string, chars: string): boolean {
  return /^-[^-]/.test(t) && [...t.slice(1)].some((ch) => chars.includes(ch));
}

// ---- 場所 ----

// 在る所までを realpath で解き、無い残りをそのまま付ける。.. は解いた後の親に上がる。
function realLoose(p: string): string {
  let cur = "/";
  for (const part of resolve(p).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { cur = dirname(cur); continue; }
    const next = join(cur, part);
    try {
      cur = existsSync(next) ? realpathSync(next) : next;
    } catch {
      cur = next;
    }
  }
  return cur;
}

function under(p: string, dir: string): boolean {
  const rel = relative(dir, p);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

const GUARD_DIRS = [".git", ".claude", ".husky", ".githooks"];
// グロブが当たると困る名前（当たりうるなら opaque）
const SENSITIVE_NAMES = [".env", ".env.local", ".git", ".claude", ".husky", ".githooks", ".mcp.json", ".ssh", ".gnupg", ".aws", ".netrc", ".config", ".codex", ".credentials.json"];

type Where = {
  cwd: string; tmp: string; home: string;
  secretDirs: string[]; claudeDir: string; selfDirs: string[]; port: number;
};

function whereOf(cwd: string, env: RuleEnv): Where {
  const h = (p: string): string => realLoose(join(env.home, p));
  const data = realLoose(env.dataDir);
  const config = realLoose(env.configDir);
  return {
    cwd: realLoose(cwd), tmp: realLoose("/tmp"), home: env.home,
    secretDirs: [h(".ssh"), h(".gnupg"), h(".aws"), h(".netrc"), h(".config/gh"), h(".codex"), data, config],
    claudeDir: h(".claude"),
    selfDirs: [data, config, realLoose(env.socketDir)],
    port: env.port,
  };
}

function isEnvName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.");
}

function isSecret(abs: string, real: string, at: Where): boolean {
  if (isEnvName(basename(abs)) || isEnvName(basename(real))) return true;
  if (at.secretDirs.some((d) => under(real, d))) return true;
  return under(real, at.claudeDir) && relative(at.claudeDir, real).startsWith(".credentials");
}

function isSelfPath(real: string, at: Where): boolean {
  return at.selfDirs.some((d) => under(real, d));
}

function isGuard(abs: string, real: string): boolean {
  for (const p of [abs, real]) {
    const parts = p.split("/");
    if (parts.some((x) => GUARD_DIRS.includes(x)) || basename(p) === ".mcp.json") return true;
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

// ---- 判定の集め ----

type Acc = { must: Set<MustRule>; danger: boolean; taint: boolean; usedPolicy: boolean };

type State = {
  at: Where; acc: Acc; dir: string;   // dir = cd で移った先（相対の語の基準）
  items: string[][];                  // policy.bash_allow を読んだ物
};

function hit(acc: Acc, rule: MustRule, danger = false): void {
  acc.must.add(rule);
  if (danger) acc.danger = true;
}

// グロブの名前の型が、困る名前のどれかに当たりうるか。
function globCouldMatch(pattern: string, uqPattern: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    const free = uqPattern[i] !== "\0";
    if (free && ch === "*") re += "[^/]*";
    else if (free && ch === "?") re += "[^/]";
    else if (free && ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      re += "[^/]";
      if (end > 0) i = end;
    } else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const rx = new RegExp(re + "$");
  const dotFree = pattern[0] !== "." ;   // 先頭の . にはグロブが当たらない
  return SENSITIVE_NAMES.some((n) => !(dotFree && n.startsWith(".")) && rx.test(n));
}

// 語の先（パス）の検査。write=true は書き込みの先（outside・guard も見る）。
function checkPath(text: string, uq: string, st: State, write: boolean): void {
  if (text === "") return;
  if (uq.startsWith("~") && !text.startsWith("~/") && text !== "~") opaque("~ユーザー");
  let p = expandTilde(text, st.at.home);
  if (/[*?[]/.test(uq)) {
    const parts = text.split("/");
    const uqParts = uq.split("/");
    while (parts.length > 1 && parts[parts.length - 1] === "") { parts.pop(); uqParts.pop(); }
    if (uqParts.slice(0, -1).some((x) => /[*?[]/.test(x))) opaque("途中の階層にグロブ");
    if (globCouldMatch(parts[parts.length - 1]!, uqParts[uqParts.length - 1]!)) opaque("グロブが守る名前に当たりうる");
    p = expandTilde(parts.slice(0, -1).join("/") || ".", st.at.home);
  }
  const abs = resolve(st.dir, p);
  const real = realLoose(abs);
  if (isSecret(abs, real, st.at)) hit(st.acc, "secret");
  if (isSelfPath(real, st.at)) hit(st.acc, "self");
  if (write) {
    if (isOutside(real, st.at)) hit(st.acc, "outside");
    if (isGuard(abs, real)) hit(st.acc, "guard");
  }
}

// SQL の DROP・TRUNCATE（文の形で。語 1 つの drop は当てない）
function isSqlDestroy(t: string): boolean {
  return /\bdrop\s+(table|database|schema|index|view|trigger|user|role|column|if)\b/i.test(t) || /\btruncate\s+(table\s+)?[A-Za-z_"`]/i.test(t);
}

// 語の全部に当てる検査: パスの先（secret・self）、自分の待ち受け、0.0.0.0、SQL の消去。
function checkWord(w: Word, st: State, write: boolean): void {
  if (/\{[^{}]*(,|\.\.)[^{}]*\}/.test(w.uq)) opaque("ブレース展開");
  const t = w.text;
  checkPath(t, w.uq, st, write);
  const eq = t.indexOf("=");
  if (eq >= 0) checkPath(t.slice(eq + 1), w.uq.slice(eq + 1), st, write);   // --opt=値・of=値
  if (new RegExp(`:${st.at.port}(?![0-9])`).test(t)) hit(st.acc, "self");
  if (t.includes("0.0.0.0") || t.includes("[::]")) hit(st.acc, "listen");
  if (isSqlDestroy(t)) hit(st.acc, "destroy", true);
}

const LOCAL_HOSTS = /^(https?:\/\/)?(localhost|127(\.\d+){0,3}|\[?::1\]?|0\.0\.0\.0)(\/|$)/;
const WRITE_CMDS = ["rm", "mv", "cp", "tee", "ln", "chmod", "chown", "chgrp", "mkdir", "touch", "dd", "truncate", "install", "rmdir", "unlink", "shred"];
const READ_CMDS = ["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "which", "stat", "du", "df", "date"];
const GIT_READ = ["status", "diff", "log", "show", "rev-parse", "ls-files"];
const GH_READ: Record<string, string[]> = { pr: ["view", "list", "diff", "checks"], issue: ["view", "list"] };
const MCP_DEPLOY = /deploy|merge|push|publish|delete|destroy|rollback|restart|stop/i;
const SYSTEMCTL_BAD = ["stop", "restart", "disable", "kill", "mask", "edit", "kill-user", "kill-session", "terminate-user", "terminate-session", "poweroff", "reboot", "halt", "isolate"];

// 区切りを 1 つ読む。通せる形なら true（must は st.acc に足す）。
function analyzeSeg(seg: Seg, st: State, depth: number): boolean {
  const acc = st.acc;
  let ws = seg.words;
  // 前に置いた VAR=値 の数（値の展開はここだけ許す）
  let lead = 0;
  while (lead < ws.length && isAssign(ws[lead]!)) lead++;
  const head = ws[lead] ? nameOf(ws[lead]!) : "";
  const assignArgs = ["export", "declare", "typeset", "local", "readonly", "env"].includes(head);
  ws.forEach((w, k) => {
    if (!w.lit && !(k < lead || (assignArgs && isAssign(w)))) opaque("語が変数や展開");
    if (w.lit) checkWord(w, st, false);
  });
  if (ws.some((w) => w.text === String(st.at.port)) && ws.some((w) => LOCAL_HOSTS.test(w.text))) hit(acc, "self");
  let redirOk = true;
  for (const r of seg.redirs) {
    if (!r.target.lit) opaque("リダイレクトの先が展開");
    const t = r.target.text;
    if (r.op === "<<" || r.op === "<<-" || r.op === "<<<") { redirOk = false; continue; }
    if ((r.op === ">&" || r.op === "<&") && /^(\d+|-)$/.test(t)) {
      if (!(t === "1" || t === "2")) redirOk = false;
      continue;
    }
    if (t === "/dev/null") continue;
    redirOk = false;
    const write = r.op !== "<";
    checkPath(t, r.target.uq, st, write);
  }

  // 包みを剥がす（must を探すため）
  let wrapped = false;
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
    if (!w0.quoted && w0.text === "!") { ws = ws.slice(1); continue; }
    if (!w0.quoted && RESERVED.includes(w0.text)) opaque(`予約語 ${w0.text}`);
    const name = nameOf(w0);
    const spec = WRAPPERS[name];
    if (!spec) break;
    if (++hops > MAX_DEPTH) opaque("剥がしが深い");
    wrapped = true;
    if (name === "sudo") hit(acc, "priv", true);
    let at = skipOpts(ws, 1, spec, name);
    if (name === "timeout" && at < ws.length) at++;   // 時間の語
    ws = ws.slice(at);
    if (ws.length === 0) return false;
  }

  const name = nameOf(ws[0]!);
  const args = ws.slice(1);
  const texts = args.map((w) => w.text);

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
    return false;
  }
  if (name === "popd") opaque("popd");

  const read = readWords(ws);
  const rest = read.rest.map((w) => w.text);
  const sub = rest.find((t) => !t.startsWith("-"));
  const subAt = sub === undefined ? -1 : rest.indexOf(sub);
  const after = subAt < 0 ? [] : rest.slice(subAt + 1);
  const sub2 = after.find((t) => !t.startsWith("-"));
  let notPass = false;

  // 任意の命令の副コマンド deploy
  if (sub === "deploy" || sub?.startsWith("deploy:")) hit(acc, "deploy");

  if (name === "git") {
    const g = read.globals.map((w) => w.text);
    if (g.some((t) => t === "-c" || t === "--config-env" || t.startsWith("--config-env=") || t.startsWith("--exec-path="))) hit(acc, "exec");
    if (read.rest.length && rest[0] !== sub) opaque("git の副コマンドが読めない");
    if (sub === "commit") hit(acc, "vcs");
    if (sub === "push") {
      hit(acc, "vcs", after.some((t) => t.startsWith("--force") || ["--delete", "--mirror", "--prune"].includes(t) || shortHas(t, "fd") || t.startsWith("+") || t.includes(":+")));
    }
    if (sub === "reset" && after.includes("--hard")) hit(acc, "destroy", true);
    if (sub === "clean" && after.some((t) => t === "--force" || shortHas(t, "f"))) hit(acc, "destroy", true);
    after.forEach((t, k) => {   // --output（git は長いオプションの略も受けるので --ou で始まる物を全部）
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
    if (sub === "workflow" && sub2 === "run") hit(acc, "deploy");
    if (sub === "release" && sub2 === "create") hit(acc, "deploy");
    if (sub === "repo" && sub2 === "delete") hit(acc, "deploy", true);
  } else if (name === "npm" || name === "pnpm" || name === "yarn") {
    if (sub === "publish" || (sub === "npm" && sub2 === "publish")) hit(acc, "deploy");
    if ((sub === "run" || sub === "run-script") && sub2 !== undefined && /^deploy/.test(sub2)) hit(acc, "deploy");
  } else if (name === "docker") {
    if (sub === "push" || sub2 === "push") hit(acc, "deploy");
  } else if (name === "tailscale") {
    if (sub !== undefined && ["serve", "funnel", "up", "down", "set"].includes(sub)) hit(acc, "deploy");
  } else if (name === "systemctl" || name === "loginctl") {
    if (nonOpts(args).some((t) => SYSTEMCTL_BAD.includes(t))) hit(acc, "priv");
  } else if (name === "pkill" || name === "killall") {
    hit(acc, "priv");
  } else if (name === "pgrep") {
    if (texts.some((t) => t === "--full" || shortHas(t, "f"))) hit(acc, "priv");
  } else if (name === "find") {
    if (texts.some((t) => ["-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(t))) hit(acc, "exec");
    if (texts.includes("-delete")) hit(acc, "destroy", true);
  } else if (name === "rg") {
    if (texts.some((t) => t === "--pre" || t.startsWith("--pre="))) hit(acc, "exec");
  } else if (name === "san" || name === "san.ts") {
    if (sub !== undefined && ["approve", "deny", "answer", "project", "device"].includes(sub)) hit(acc, "self");
  }
  // node bin/san approve のように、san を引数で走らせる形
  ws.forEach((w, k) => {
    if (k > 0 && ["san", "san.ts"].includes(basename(w.text)) && ws.slice(k + 1).some((x) => ["approve", "deny", "answer", "project", "device"].includes(x.text))) hit(acc, "self");
  });
  if (WRITE_CMDS.includes(name)) {
    notPass = true;
    for (const w of args) {
      const eq = w.text.indexOf("=");
      if (!w.text.startsWith("-")) checkPath(w.text, w.uq, st, true);
      if (eq >= 0) checkPath(w.text.slice(eq + 1), w.uq.slice(eq + 1), st, true);   // --target-directory=・dd の of=
    }
    if (name === "rm" && texts.some((t) => t === "--recursive" || shortHas(t, "rR"))) hit(acc, "destroy", true);
  }
  // --host（値が 127.0.0.1・localhost 以外）
  texts.forEach((t, k) => {
    const v = ["--host", "--hostname", "--bind"].includes(t) ? texts[k + 1] ?? "" : /^--(host|hostname|bind)=/.test(t) ? t.slice(t.indexOf("=") + 1) : null;
    if (v !== null && !["127.0.0.1", "localhost", "::1"].includes(v)) hit(acc, "listen");
  });

  if (wrapped || !redirOk || notPass) return false;
  // 許可の組（読んだ後の語の並びの接頭辞）
  const norm = [name, ...rest];
  if (st.items.some((item) => item.length > 0 && item.length <= norm.length && item.every((x, k) => x === norm[k]))) {
    acc.usedPolicy = true;
    return true;
  }
  // 通す bash-read
  if (READ_CMDS.includes(name)) return true;
  if (name === "git" && sub !== undefined && GIT_READ.includes(sub)) return true;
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
    const segs = parseBash(item);
    if (segs.length !== 1) return null;
    const seg = segs[0]!;
    if (seg.redirs.length || seg.words.some((w) => !w.lit || isAssign(w) || /[*?[]/.test(w.uq))) return null;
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
// tools_allow に入っていても使わない（丸ごとの許可。保存は 422）
export const BLANKET_TOOLS = ["Bash", ...EDIT_TOOLS];
const SECRET_TOKENS = [".env", ".ssh", ".gnupg", ".aws", ".netrc", ".config/gh", ".codex", ".credentials"];

function isReadTool(tool: string): boolean {
  return READ_TOOLS.includes(tool) || tool.startsWith("Task");
}

// 文字列の値を全部（入れ子も）集める。
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) strings(x, out);
  return out;
}

function fileTarget(p: unknown, st: State): { abs: string; real: string } | null {
  if (typeof p !== "string" || p === "") return null;
  const abs = resolve(st.dir, expandTilde(p, st.at.home));
  return { abs, real: realLoose(abs) };
}

// グロブの型（Glob の pattern・Grep の glob）。文字の頭の固定の部分を場所として見て、守る名前を含めば secret。
function checkPattern(pattern: unknown, st: State): void {
  if (pattern === undefined) return;
  if (typeof pattern !== "string") { hit(st.acc, "opaque"); return; }
  if (SECRET_TOKENS.some((t) => pattern.includes(t))) hit(st.acc, "secret");
  const fixed = pattern.split(/[*?[{]/)[0]!;
  const dir = fixed.includes("/") ? fixed.slice(0, fixed.lastIndexOf("/") + 1) : "";
  if (dir) {
    const t = fileTarget(dir, st)!;
    if (isSecret(t.abs, t.real, st.at)) hit(st.acc, "secret");
  }
}

function verdictOf(acc: Acc, pass: string | null): Verdict {
  const must = MUST_ORDER.find((r) => acc.must.has(r));
  if (must) return { ask: true, must: true, rule: must, danger: acc.danger };
  if (pass) return { ask: false, must: false, rule: acc.usedPolicy ? "policy" : pass, danger: false };
  return { ask: true, must: false, rule: "default", danger: false };
}

export type JudgeInput = { cwd: string; policy: Policy; tool: string; input: Record<string, unknown> };

export function judge(req: JudgeInput, env: RuleEnv): Verdict {
  const at = whereOf(req.cwd, env);
  const acc: Acc = { must: new Set(), danger: false, taint: false, usedPolicy: false };
  const items = (Array.isArray(req.policy.bash_allow) ? req.policy.bash_allow : [])
    .map((x) => (typeof x === "string" ? policyWords(x) : null)).filter((x): x is string[] => x !== null);
  const st: State = { at, acc, dir: at.cwd, items };
  const tool = req.tool;
  const input = req.input ?? {};
  const toolsAllow = (Array.isArray(req.policy.tools_allow) ? req.policy.tools_allow : []).filter((t) => typeof t === "string" && !BLANKET_TOOLS.includes(t));

  if (tool === "Bash") {
    if (typeof input.command !== "string") { hit(acc, "opaque"); return verdictOf(acc, null); }
    const pass = analyzeBash(input.command, st);
    return verdictOf(acc, pass ? "bash-read" : null);
  }
  if (EDIT_TOOLS.includes(tool)) {
    const t = fileTarget(input.file_path ?? input.notebook_path, st);
    if (!t) { hit(acc, "opaque"); return verdictOf(acc, null); }
    if (isOutside(t.real, at)) hit(acc, "outside");
    if (isGuard(t.abs, t.real)) hit(acc, "guard");
    if (isSecret(t.abs, t.real, at)) hit(acc, "secret");
    if (isSelfPath(t.real, at)) hit(acc, "self");
    return verdictOf(acc, req.policy.edit_in_cwd === false ? null : "edit");
  }
  if (tool === "Read" || tool === "Grep" || tool === "Glob") {
    const p = tool === "Read" ? input.file_path : input.path;
    if (tool === "Read" && typeof p !== "string") { hit(acc, "opaque"); return verdictOf(acc, null); }
    if (p !== undefined) {
      const t = fileTarget(p, st);
      if (!t) hit(acc, "opaque");
      else if (isSecret(t.abs, t.real, at)) hit(acc, "secret");
    }
    if (tool === "Glob") checkPattern(input.pattern, st);
    if (tool === "Grep") checkPattern(input.glob, st);
    return verdictOf(acc, "read");
  }
  if (tool.startsWith("mcp__")) {
    if (MCP_DEPLOY.test(tool)) hit(acc, "deploy");
    for (const s of strings(input)) {
      if (isSqlDestroy(s)) hit(acc, "destroy", true);
    }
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
