// 承認の判定（docs/design/m1-core.md §5.1〜§5.3）。台帳に触らない純関数（ファイルの realpath だけ見る）。
// 順: (1) 必ず訊く型 → 訊く (2) 許可の組（policy）→ 通す (3) 通す型 → 通す (4) ほか → 訊く。
// Bash は文字列の一致で見ず、§5.2 の手順（切る → 包みを剥がす → 大域オプションを飛ばす → 読めない形は opaque）で読む。
// 迷ったら訊く側に倒す: 読めない・知らない形は opaque（必ず訊く）にする。
import { type Dirent, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Policy } from "../ports.ts";

export type MustRule = "remote_destroy" | "self" | "secret" | "vcs" | "deploy" | "priv" | "listen" | "outside" | "guard" | "exec" | "destroy" | "opaque";
// 表（§5.3）の順。複数に当たったら、先の物を rule にする（表示用。danger はどれか 1 つでも在れば付く）。当たった型の全部は Verdict.kinds。
// カードに残す型（remote_destroy・self・secret。discord.md §3.2）を先頭に置き、ほかの型と重なっても型の名前に出す
export const MUST_ORDER: MustRule[] = ["remote_destroy", "self", "secret", "vcs", "deploy", "priv", "listen", "outside", "guard", "exec", "destroy", "opaque"];

// 判定に要る置き場と待ち受け。表はコードの定数で、ここには場所だけを渡す（§5.5 の 1）。
export type RuleEnv = {
  home: string;        // $HOME（~ の展開と secret の基準）
  dataDir: string;     // Server のデータの置き場
  configDir: string;   // Server の設定の置き場（config.json の在るフォルダ）
  socketDir: string;   // ソケットの置き場
  port: number;        // 自分の待ち受け（127.0.0.1:<port>）
  codeDir?: string;    // 動いている Server のコードの根（書けば次の起動で走る。危険の印だけに使う）
};

// ask=false は通す。must は (1) に当たった（policy でも外せない）。rule は当たった型の名前（approvals.rule）。
// 通すときの rule: read・edit・bash-read・policy。(4) で訊くときは "default"、質問は gate が "question" を付ける。
// kinds は当たった必ず訊く型の全部（MUST_ORDER の順。通す・既定で訊くときは空）。D5b はこれで「カードに残す型のどれかが在るか」を見る。
export type Verdict = { ask: boolean; must: boolean; rule: string; danger: boolean; kinds: MustRule[] };

// ---- Bash を切る（§5.2 の 1）----

// 語。uq は text と同じ長さで、クォートや展開の中の字を \0 にした物（グロブ・ブレース・チルダ・代入はこれで見る）。
export type Word = { text: string; uq: string; quoted: boolean; lit: boolean; env?: boolean; pwd?: boolean };
// lit=false は $X・$(…)・バッククォートを含む。env は環境変数の展開（$X・${…}・$$ など）を含む。pwd は $PWD を置き換えた
type Redir = { op: string; target: Word; body?: string };   // body はヒアドキュメントの中身
export type Seg = { words: Word[]; redirs: Redir[]; pipeIn?: boolean };   // pipeIn は前の区切りから | で受ける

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
const MAX_LINKS = 40;              // 先の無い symlink を辿る回数
const MAX_GLOB_NAMES = 512;        // 読む命令の引数のグロブを展開した名前の数（#50）
const MAX_GLOB_WALK = 4096;        // その展開で readdir から見る項目の数
const MAX_GLOB_LEN = 1024;         // その型の字数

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
// 置き換えてよい変数（$PWD・$HOME）。それ以外の変数の展開は env の印を付ける。
export type Vars = { PWD: string; HOME: string };

function parseInto(src: string, depth: number, out: Seg[], vars: Vars | null): void {
  if (depth > MAX_DEPTH) opaque("入れ子が深い");
  const len = src.length;
  let seg: Seg = { words: [], redirs: [] };
  let w: Word | null = null;
  let redirOp: string | null = null;
  const heredocs: { delim: string; strip: boolean; quoted: boolean; redir: Redir }[] = [];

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
      }
      const redir: Redir = { op: redirOp, target: word };
      if (redirOp === "<<" || redirOp === "<<-") heredocs.push({ delim: word.text, strip: redirOp === "<<-", quoted: word.quoted, redir });
      seg.redirs.push(redir);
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
  const sub = (inner: string): void => parseInto(inner, depth + 1, out, vars);
  const envVar = (raw: string, name: string): void => {
    if (vars && (name === "PWD" || name === "HOME")) {
      for (const ch of vars[name]) add(ch, true);
      if (name === "PWD") start().pwd = true;
      return;
    }
    mark(raw);
    start().env = true;
  };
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
      envVar(src.slice(j, end + 1), inner);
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
      envVar(src.slice(j, k), src.slice(j + 1, k));
      return k;
    }
    if (n === "?" || n === "#") {   // 終了の値・引数の数（環境から来ない）
      mark(src.slice(j, j + 2));
      return j + 2;
    }
    if (n !== undefined && /[0-9@*$!-]/.test(n)) {   // $$・$!・$1・$@ など
      envVar(src.slice(j, j + 2), "");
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
      hd.redir.body = body;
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
      const pipe = src[i + 1] !== "|";
      endSeg(); i += src[i + 1] === "|" || src[i + 1] === "&" ? 2 : 1;
      if (pipe) seg.pipeIn = true;
      continue;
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

export function parseBash(src: string, depth = 0, vars: Vars | null = null): Seg[] {
  const out: Seg[] = [];
  parseInto(src, depth, out, vars);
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
// git の設定のうち、後で自動で走る物・取ってくる先を差し替える鍵（小文字で比べる。git config・git -c・--config-env で guard。#85）。alias は値が ! で始まる物だけ
const GIT_GUARD_KEYS = [/^core\.(hookspath|sshcommand|fsmonitor|editor|pager|askpass|gitproxy|attributesfile)$/, /^credential\.(.+\.)?helper$/, /^filter\..+\.(clean|smudge|process)$/,
  /^diff\..+\.(textconv|command)$/, /^diff\.external$/, /^pager\..+$/, /^merge\..+\.driver$/, /^sequence\.editor$/, /^gpg\.(.+\.)?program$/, /^init\.templatedir$/,
  /^url\..+\.(pushinsteadof|insteadof)$/, /^remote\..+\.(url|pushurl|uploadpack|receivepack)$/, /^submodule\..+\.update$/, /^protocol\.(.+\.)?allow$/,
  /^include\.path$/, /^includeif\..+\.path$/];
function gitGuardKey(key: string, value: string | undefined): boolean {
  const k = key.toLowerCase();
  if (k.startsWith("alias.")) return value === undefined || value.trimStart().startsWith("!");   // 値の分からない alias（--config-env）も
  return GIT_GUARD_KEYS.some((r) => r.test(k));
}
// git config の読むだけの形（--get・-l など）と、値を取るオプション
const GIT_CONFIG_READ = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "-l", "--list"];   // --show-origin などは読みの印にしない（値が在れば書き）
const GIT_CONFIG_VALS = ["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"];
// 前置きの VAR=値 のうち、git・npm の設定と ssh の命令を差し替える物（#85）
const GUARD_ENV = new RegExp(`^(GIT_CONFIG(_[A-Z0-9_]+)?|GIT_SSH|GIT_SSH_COMMAND|GIT_EXTERNAL_DIFF|GIT_EXEC_PATH|GIT_ASKPASS|SSH_ASKPASS|GIT_EDITOR|GIT_SEQUENCE_EDITOR`
  + `|GIT_PAGER|GIT_PROXY_COMMAND|GIT_TEMPLATE_DIR|npm_config_[A-Z0-9_]+|YARN_[A-Z0-9_]+|BUN_CONFIG_[A-Z0-9_]+)\\+?=`, "i");
// npm の config・pkg の前で値を取るオプション（npm config --location project set …）
const NPM_CONFIG_VALS = ["--location", "-L", "--registry", "--userconfig", "--globalconfig", "--prefix"];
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
// 1 語だけでは許せない物（何でも走らせる処理系。node --test のように入口を決めれば許せる）
const BARE_RUNNERS = ["node", "python", "python3", "perl", "ruby", "awk", "bash", "sh", "deno", "bun", "php", "lua",
  "cargo", "go", "npm", "pnpm", "yarn", "pip", "uv", "gem", "brew", "apt", "kill", "pkill", "killall", "systemctl"];
// 項目にできない物（外へつなぐ・中で走らせる・画面を開く）。後ろに何を書いても許さない
const NEVER_ITEMS = [["ssh"], ["scp"], ["rsync"], ["curl"], ["wget"], ["nc"], ["docker", "exec"], ["docker", "run"], ["kubectl", "exec"],
  ["vim"], ["vi"], ["nano"], ["emacs"], ["man"], ["sqlite3"], ["psql"], ["mysql"], ["redis-cli"]];
// 項目の語の並び（policyWords の後）が、命令の頭として使えない形か（包み・シェル・git と gh の書く副コマンド）。
export function itemShapeProblem(item: string[]): string | null {
  const words = [basename(item[0]!), ...item.slice(1)];   // パスで書いた命令（/usr/bin/sudo）も名前で見る
  if (WRAPPER_NAMES.includes(words[0]!)) return `包みとシェル（${words[0]}）で始まる項目は使えない`;
  if (words.length === 1 && BARE_RUNNERS.includes(words[0]!)) return `${words[0]} だけの項目は使えない（node --test のように入口を書く）`;
  const never = NEVER_ITEMS.find((p) => p.every((x, k) => words[k] === x));
  if (never) return `${never.join(" ")} は項目にできない`;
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
// 先の無い symlink は readlink で辿る（回数は MAX_LINKS まで。#50）。
function realLoose(p: string, b: Budget, hops = 0): string {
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
      const link = danglingLink(next, b);
      if (link !== null) {
        if (hops >= MAX_LINKS) opaque("symlink が多い");
        real = realLoose(resolve(cur, link), b, hops + 1);
      }
    }
    b.memo.set(next, real);
    cur = real;
  }
  return cur;
}

// p が symlink なら指す先（readlink のまま）。でなければ null
function danglingLink(p: string, b: Budget): string | null {
  if ((b.fs += 2) > MAX_FS) opaque("fs の上限");
  try {
    return lstatSync(p).isSymbolicLink() ? readlinkSync(p) : null;
  } catch {
    return null;
  }
}

function under(p: string, dir: string): boolean {
  const rel = relative(dir, p);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

const GUARD_DIRS = [".git", ".claude", ".husky", ".githooks"];
// git・npm・yarn・bun が読んで命令や取ってくる先を決める設定（場所を問わない。~/.config/git/config は isGuard で。#85）
const GUARD_NAMES = [".mcp.json", ".gitconfig", ".npmrc", ".yarnrc", ".yarnrc.yml", "bunfig.toml", ".bunfig.toml", ".gitmodules", ".gitattributes"];
// グロブが当たると困る名前（当たりうるなら opaque）
const SENSITIVE_NAMES = [".env", ".env.local", ".envrc", ".git", ".claude", ".husky", ".githooks", ".mcp.json", ".ssh", ".gnupg", ".aws", ".netrc",
  ".npmrc", ".git-credentials", ".docker", ".kube", ".config", ".codex", ".credentials.json", "id_rsa", "id_ed25519", "x.pem", "x.key"];
// ホームの下の秘密（フォルダかファイル）
const HOME_SECRETS = [".ssh", ".gnupg", ".aws", ".netrc", ".npmrc", ".git-credentials", ".docker/config.json", ".kube", ".config/gh", ".codex",
  ".bash_history", ".zsh_history", ".python_history", ".node_repl_history", ".psql_history", ".claude.json", ".claude/backups",
  ".claude/projects", ".claude/history.jsonl", ".claude/todos", ".claude/shell-snapshots",
  ".claude/file-history", ".claude/paste-cache", ".claude/sessions", ".claude/session-env"];   // Claude の会話の記録・入力の履歴・todo・シェルの写し・編集の控え・貼った物（#85）

type Where = {
  cwd: string; tmp: string; home: string; b: Budget;
  secrets: string[];        // 秘密の置き場（この下は secret。祖先を再帰で読むのも secret）
  claudeDir: string; selfDirs: string[]; port: number;
  sockDirs: string[];       // ソケットの置き場（書いたままと実体）
  codeDirs: string[];       // Server のコードの根（実体）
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
    sockDirs: [...new Set([resolve(env.socketDir), realLoose(env.socketDir, b)])],
    codeDirs: env.codeDir ? [realLoose(env.codeDir, b)] : [],
    port: env.port,
  };
}

// Claude の資格情報の名前（.credentials・.credentials.json とその控え）。cwd の中でも（.claude/.credentials.json。#50）
const isCredName = (name: string): boolean => name === ".credentials" || name === ".credentials.json" || name.startsWith(".credentials.json.");

function isSecretName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.") || name === ".envrc" || name.endsWith(".pem") || name.endsWith(".key") || name.startsWith("id_")
    || name === ".netrc" || name === ".npmrc" || name === ".git-credentials" || isCredName(name);
}

function isSecret(abs: string, real: string, at: Where): boolean {
  if (isSecretName(basename(abs)) || isSecretName(basename(real))) return true;
  if (at.secrets.some((d) => under(real, d)) && !isMemory(real, at)) return true;
  if (under(abs, "/proc") || under(real, "/proc")) return true;   // /proc の下は全部（環境・メモリ・開いたファイル）
  if (dirname(real) === dirname(at.claudeDir) && basename(real).startsWith(".claude.json")) return true;   // ~/.claude.json の控え（.backup・.tmp など）
  return under(real, at.claudeDir) && relative(at.claudeDir, real).startsWith(".credentials");
}

// auto-memory（~/.claude/projects/<名>/memory/ の下。実体で見る）は作業セッションが毎回読み書きするので secret から外す（#85）
function isMemory(real: string, at: Where): boolean {
  const projects = join(at.claudeDir, "projects");
  if (!under(real, projects)) return false;
  return relative(projects, real).split("/")[1] === "memory";
}

// 再帰で読む物の先が、秘密の置き場の祖先（か同じ）か。
function isSecretAncestor(real: string, at: Where): boolean {
  return at.secrets.some((d) => under(d, real)) || real === "/proc" || under("/proc", real) || hasCreds(real, at);
}

// .claude のフォルダの直下に資格情報が在るか（grep -r x .claude。#50）。見られないなら在る側に倒す
function hasCreds(real: string, at: Where): boolean {
  if (basename(real) !== ".claude") return false;
  if (++at.b.fs > MAX_FS) opaque("fs の上限");
  try {
    return readdirSync(real).some(isCredName);
  } catch {
    return true;
  }
}

// 最後の階層がグロブのとき、その親が秘密を持ちうる置き場か（cat .ssh/*・cat ~/.claude/*）。
// ほかの .claude は直下に資格情報が在るときだけ（cat .claude/settings*.json は当てない）
function isSecretPlace(abs: string, real: string, at: Where): boolean {
  if ([abs, real].some((p) => HOME_SECRETS.some((e) => p === e || p.endsWith(`/${e}`)))) return true;
  return real === at.claudeDir || hasCreds(real, at);
}

function isSelfPath(real: string, at: Where): boolean {
  return at.selfDirs.some((d) => under(real, d));
}

// 守る名前（cwd の中なら cwd からの相対で見る）と、裸のリポジトリの形（objects・refs・HEAD・config の並ぶフォルダ）。
function isGuard(abs: string, real: string, at: Where): boolean {
  for (const p of [abs, real]) {
    const rel = under(p, at.cwd) ? relative(at.cwd, p) : p;
    const parts = rel.split("/");
    if (parts.some((x) => GUARD_DIRS.includes(x)) || GUARD_NAMES.includes(basename(p))) return true;
  }
  if ([abs, real].some((p) => p === join(at.home, ".config", "git", "config"))) return true;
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

// 書くと後で勝手に実行される置き場（#50 の決定 3。危険の印）。~/ はホームから、/ で終わる物はその下の全部、* で終わる物は名前の前置
const AUTORUN = [
  // シェルの起動
  "~/.bashrc", "~/.bash_profile", "~/.bash_login", "~/.bash_logout", "~/.bash_aliases", "~/.profile", "~/.zshrc", "~/.zshenv", "~/.zprofile", "~/.zlogin",
  "~/.config/fish/", "~/.inputrc", "~/.pam_environment", "~/.xprofile", "~/.xinitrc", "~/.config/environment.d/",
  // 自動の実行
  "~/.config/systemd/", "~/.config/autostart/", "~/.local/share/systemd/", "/etc/", "/usr/local/bin/", "/usr/local/sbin/", "~/.local/bin/", "~/bin/",
  "/var/spool/cron/", "~/.config/cron*", "~/.cargo/env", "~/.cargo/bin/",
  // 道具の設定で命令が走る物
  "~/.gitconfig", "~/.config/git/", "~/.ssh/config", "~/.ssh/authorized_keys", "~/.ssh/authorized_keys2", "~/.ssh/rc", "~/.npmrc", "~/.config/npm/", "~/.nvm/",
  "~/.claude/settings.json", "~/.claude/settings.local.json", "~/.claude/skills/", "~/.claude/agents/", "~/.claude/commands/", "~/.claude/hooks/",
  "~/.claude/plugins/", "~/.claude/rm-guard/", "~/.claude/CLAUDE.md", "~/.claude.json", "~/.local/share/claude/versions/", "~/.codex/", "~/.config/self-agent-next/", "~/.local/share/self-agent-next/",
  "~/.vimrc", "~/.config/nvim/", "~/.tmux.conf", "~/.config/tmux/",
];

// 書き込みの先（abs・real）が AUTORUN か、Server の置き場（データ・設定・ソケット・コードの根）に当たるか。表の場所も実体に解いて比べる。
// 先は、書いたまま・実体・親だけ実体に解いた道（最後の symlink を辿らない）の 3 つで見る。
// g は最後の階層がグロブのときの型（abs・real はその親）。当たりうる名前が在れば当てる。anc は置き場の祖先・置き場そのもの（mv・rm）も当てる
function isAutorun(abs: string, real: string, g: { pattern: string; uq: string } | null, at: Where, anc = false): boolean {
  const ps = [abs, real, g ? abs : halfReal(abs, at)];
  const places: { place: string; kind: string }[] = [];
  for (const e of AUTORUN) {
    const { base, kind } = autorunPlace(e, at.home);
    for (const place of new Set([base, realLoose(base, at.b)])) places.push({ place, kind });
  }
  for (const d of [...at.selfDirs, ...at.codeDirs]) places.push({ place: d, kind: "dir" });
  for (const { place, kind } of places) {
    for (const p of ps) {
      if (kind === "dir" && under(p, place)) return true;
      if (kind === "file" && !g && p === place) return true;
      if (kind === "prefix" && under(p, dirname(place))) {
        const first = relative(dirname(place), p).split("/")[0]!;   // ~/.config の直下の名前（~/.config/crontab/x なら crontab）
        if (first.startsWith(basename(place))) return true;
      }
      if (anc && under(place, p)) return true;
      if (g && dirname(place) === p && globMatch(g.pattern, g.uq, basename(place) + (kind === "prefix" ? "x" : ""))) return true;
    }
  }
  return false;
}

// 親だけ実体に解いた道（最後の symlink は辿らない）
function halfReal(abs: string, at: Where): string {
  return join(realLoose(dirname(abs), at.b), basename(abs));
}

// AUTORUN の 1 項目を、ホームを開いた道と種類（dir・prefix・file）にする
function autorunPlace(e: string, home: string): { base: string; kind: "dir" | "prefix" | "file" } {
  const raw = e.startsWith("~/") ? join(home, e.slice(2)) : e;
  return { base: raw.replace(/[/*]$/, ""), kind: raw.endsWith("/") ? "dir" : raw.endsWith("*") ? "prefix" : "file" };
}

// グロブの名前の型が、name で始まる名前に当たりうるか（~/.config/cron* の比べ）
function globPrefix(pattern: string, uq: string, name: string): boolean {
  for (let j = 1; j <= pattern.length; j++) {
    if (globMatch(pattern.slice(0, j), uq.slice(0, j), name)) return true;
  }
  return false;
}

// 途中の階層がグロブの書き込みの先（tee ~/.loca?/bin/x）が、表の置き場に当たりうるか。階層ごとにグロブで比べる
function autorunByGlob(text: string, uq: string, st: State): boolean {
  const home = st.at.home;
  const tilde = text === "~" || text.startsWith("~/");
  const absText = tilde ? home + text.slice(1) : text;
  const lit = (x: string): string => x.replace(/[^/]/g, "\0");   // 階層の区切りを残してクォートの中の字にする
  const absUq = tilde ? lit(home) + uq.slice(1) : uq;
  const places = [...AUTORUN.map((e) => autorunPlace(e, home)), ...[...st.at.selfDirs, ...st.at.codeDirs].map((d) => ({ base: d, kind: "dir" as const }))];
  for (const dir of isAbsolute(absText) ? [""] : st.dirs) {
    const pre = isAbsolute(absText) ? "" : `${dir.replace(/\/$/, "")}/`;
    const pat = (pre + absText).split("/");
    const pu = (lit(pre) + absUq).split("/");
    for (const { base, kind } of places) {
      const ep = base.split("/");
      if (pat.length < ep.length || (kind === "file" && pat.length !== ep.length)) continue;
      if (ep.every((name, k) => globMatch(pat[k]!, pu[k]!, name) || (kind === "prefix" && k === ep.length - 1 && globPrefix(pat[k]!, pu[k]!, name)))) return true;
    }
  }
  return false;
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

// グロブの語の形が読めないなら、その理由（#64 のレビュー）。引用した / で階層の数が text と uq で食い違う・
// 読み違えうる […]（[[ で始まる・[!] [^] []…]・中に引用や \ や / や [ ・閉じない [）。globMatch は最初の ] で閉じる簡単な形だけを読む
function globUnreadable(text: string, uq: string): string | null {
  if (text.split("/").length !== uq.split("/").length) return "引用した / とグロブ";
  for (let i = 0; i < uq.length; i++) {
    if (uq[i] !== "[") continue;
    let j = i + 1;
    if (uq[j] === "!" || uq[j] === "^") j++;
    if (uq[j] === "]" || uq[j] === "[") return "[…] の形";
    const end = uq.indexOf("]", j);
    if (end < 0) return "閉じない [";
    if (/[\0[\\/]/.test(uq.slice(j, end))) return "[…] の中に引用や \\";
    i = end;
  }
  return null;
}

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
  at: Where; acc: Acc;
  dirs: string[];                     // 相対の語の基準になりうる場所（元の cwd と cd の先の全部。cd は失敗しうるので両方で見る）
  cdSeen: boolean;
  vars: Vars;                         // 置き換える $PWD・$HOME
  items: string[][];                  // policy.bash_allow を読んだ物
  editInCwd: boolean;
  words: number;
  netSeen: boolean;                   // 通信する命令が在った（命令の列に Discord のホストも在れば self）
  chain: string[];                    // | で繋がった前の区切りの語（通信する命令・解釈系へ流す形の Discord の検査）
};

function hit(acc: Acc, rule: MustRule, danger = false): void {
  acc.must.add(rule);
  if (danger) acc.danger = true;
}

type PathInfo = { abs: string; real: string; glob: boolean };

// 語の先（パス）の検査。write=true は書き込みの先（outside・guard も見る）。グロブは「当たりうる最も広い範囲」で見る。
// 相対の語は、基準になりうる場所（st.dirs）の全部で見て、全部の先を返す。
// mark=true は書き込みの先として危険の印を見る（cp・ln・install の元などは false）。anc は置き場の祖先・置き場そのものも当てる（mv・rm）
function checkPath(text: string, uq: string, st: State, write: boolean, mark = write, anc = false): PathInfo[] {
  if (text === "") return [];
  if (uq.startsWith("~") && !text.startsWith("~/") && text !== "~") opaque("~ユーザー");
  let p = expandTilde(text, st.at.home);
  let glob = false;
  let lastGlob: { pattern: string; uq: string } | null = null;   // 最後の階層だけがグロブなら、その型
  if (isGlob(uq)) {
    glob = true;
    // [ だけの語は test の [。読めない形は opaque に当てるが、投げずに続ける（後ろの区切りの git push などの型を隠さない）
    if (uq !== "[" && globUnreadable(text, uq)) hit(st.acc, "opaque");
    const parts = text.split("/");
    const uqParts = uq.split("/");
    while (parts.length > 1 && parts[parts.length - 1] === "") { parts.pop(); uqParts.pop(); }
    if (parts.length > MAX_PATH_DEPTH) opaque("パスが深い");
    const first = uqParts.findIndex((x) => isGlob(x));
    if (write && first < parts.length - 1) {
      if (mark && autorunByGlob(text, uq, st)) st.acc.danger = true;
      opaque("書き込みの先の途中の階層にグロブ");
    }
    if (first === parts.length - 1) lastGlob = { pattern: parts[first]!, uq: uqParts[first]! };
    for (let k = first; k < parts.length; k++) {
      const names = k === parts.length - 1 ? SENSITIVE_NAMES : SENSITIVE_NAMES.filter((n) => n.startsWith("."));   // 途中の階層はフォルダの名前だけ
      if (isGlob(uqParts[k]!) && names.some((n) => globMatch(parts[k]!, uqParts[k]!, n))) {
        secretByGlob(parts.slice(0, first).join("/") || (text.startsWith("/") ? "/" : "."), lastGlob, st);
        opaque("グロブが守る名前に当たりうる");
      }
    }
    p = expandTilde(parts.slice(0, first).join("/") || (text.startsWith("/") ? "/" : "."), st.at.home);
    // 途中の階層がグロブで、最後の名前が秘密の名前（cat */.credentials.json・head */id_rsa）
    if (!lastGlob && isSecretName(parts[parts.length - 1]!)) hit(st.acc, "secret");
  }
  const out: PathInfo[] = [];
  for (const dir of isAbsolute(p) ? [st.dirs[0]!] : st.dirs) {
    const abs = resolve(dir, p);
    const real = realLoose(abs, st.at.b);
    if (isSecret(abs, real, st.at)) hit(st.acc, "secret");
    if (isSelfPath(real, st.at)) hit(st.acc, "self");
    if (glob && !lastGlob && isSecretAncestor(real, st.at)) hit(st.acc, "secret");
    if (lastGlob && isSecretPlace(abs, real, st.at)) hit(st.acc, "secret");   // 途中の階層のグロブは、固定の頭の下を全部読みうる
    if (lastGlob && ((real === "/" && globMatch(lastGlob.pattern, lastGlob.uq, "proc"))
      || st.at.secrets.some((d) => dirname(d) === real && globMatch(lastGlob.pattern, lastGlob.uq, basename(d))))) hit(st.acc, "secret");
    if (write) {
      if (!glob && isOutside(halfReal(abs, st.at), st.at)) hit(st.acc, "outside");   // 先が symlink でも、その symlink が外に在れば置き換わる（sed -i・cp --remove-destination）
      if (isScopeWrite(abs, real) || (lastGlob && globMatch(lastGlob.pattern, lastGlob.uq, "cgroup.procs"))) hit(st.acc, "self");
      if (isOutside(real, st.at)) hit(st.acc, "outside");
      if (isGuard(abs, real, st.at)) hit(st.acc, "guard");
      if (mark && isAutorun(abs, real, lastGlob, st.at, anc)) st.acc.danger = true;
    }
    out.push({ abs, real, glob });
  }
  return out;
}

// グロブの当たりうる範囲に秘密の置き場が在るなら secret（opaque に倒す前に、理由を secret にする）。
// g は最後の階層だけがグロブのときの型。null なら途中の階層がグロブ（固定の頭の下を全部読みうる）。
function secretByGlob(fixed: string, g: { pattern: string; uq: string } | null, st: State): void {
  for (const dir of st.dirs) {
    const abs = resolve(dir, expandTilde(fixed, st.at.home));
    const real = realLoose(abs, st.at.b);
    if (!g) { if (isSecretAncestor(real, st.at)) hit(st.acc, "secret"); continue; }
    if (isSecretPlace(abs, real, st.at)) hit(st.acc, "secret");
    if (real === "/" && globMatch(g.pattern, g.uq, "proc")) hit(st.acc, "secret");
    if (st.at.secrets.some((d) => dirname(d) === real && globMatch(g.pattern, g.uq, basename(d)))) hit(st.acc, "secret");
  }
}

// 読むだけの命令（通す引数の表を持つ物）の、読む位置の語のうちグロブの物（#50 の決定）。
// 包み・前に置いた代入・展開の在る形、命令の位置のグロブ、ブレース展開は見ない（今のまま）
function globReadArgs(ws: Word[]): Set<Word> {
  const out = new Set<Word>();
  const w0 = ws[0];
  if (!w0 || !w0.lit || isAssign(w0) || isGlob(w0.uq)) return out;
  const spec = SPECS[nameOf(w0)];
  const args = ws.slice(1);
  if (!spec || spec.any || spec.rest !== "read" || args.some((w) => !w.lit)) return out;
  const r = readArgs(spec, args);
  if (!r) return out;
  // 決まった位置（pos）は展開しない。名前が増えると後ろの位置がずれる（uniq の 2 つ目は出力先）。rest の読む位置だけ
  const fixed = (spec.pos?.length ?? 0) - (spec.script?.some((o) => r.opts.includes(o)) ? 1 : 0);
  r.pos.forEach((p, k) => { if (k >= fixed && isGlob(p.w.uq) && !hasBrace(p.w.uq)) out.add(p.w); });
  return out;
}

// グロブを実際の名前（絶対の道）に展開する。bash の既定: 頭の . は型の頭が . の時だけ当たる・/ をまたがない・. と .. は当てない・当たり 0 なら語のまま。
// 基準の場所（st.dirs）の全部で展開し、全部の名前を返す。[…] は当たりうる側に広く見るので、語のままの名前も足す。
// 固定の頭が cwd の外・symlink の階層を辿る・頭が - の名前（オプションになる）・上限を超える・読めない階層が在るときは null（今の扱いに戻す）。
// 型が指す階層だけを readdir する（node_modules などを歩かない）。
function expandGlob(text: string, uq: string, st: State): string[] | null {
  if (text.length > MAX_GLOB_LEN || uq.startsWith("~") || text.includes("=") || globUnreadable(text, uq)) return null;
  const parts = text.split("/");
  const uqParts = uq.split("/");
  while (parts.length > 1 && parts[parts.length - 1] === "") { parts.pop(); uqParts.pop(); }   // 末尾の / は名前の全部で見る（フォルダに限るより広い）
  if (parts.length > MAX_PATH_DEPTH) return null;
  const first = uqParts.findIndex((x) => isGlob(x));
  if (first < 0) return null;
  const head = parts.slice(0, first).join("/") || (text.startsWith("/") ? "/" : ".");
  const bracket = /\[/.test(uq);
  const out: string[] = [];
  let walked = 0;
  const fail = (e: unknown): boolean => !["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "");
  for (const dir of isAbsolute(head) ? [st.dirs[0]!] : st.dirs) {
    const start = resolve(dir, head);
    if (!under(realLoose(start, st.at.b), st.at.cwd)) return null;
    let cur = [start];
    for (let k = first; k < parts.length; k++) {
      const last = k === parts.length - 1;
      const next: string[] = [];
      for (const c of cur) {
        if (++st.at.b.fs > MAX_FS) return null;
        if (isGlob(uqParts[k]!)) {
          let ents: Dirent[];
          try {
            ents = readdirSync(c, { withFileTypes: true });
          } catch (e) {
            if (fail(e)) return null;
            continue;
          }
          if ((walked += ents.length) > MAX_GLOB_WALK) return null;
          for (const d of ents) {
            if (!globMatch(parts[k]!, uqParts[k]!, d.name)) continue;
            if (k === 0 && d.name.startsWith("-")) return null;   // 名前がオプションとして読まれる（rg x * の --pre=…）
            if (!last && d.isSymbolicLink()) return null;          // symlink の階層は辿らない
            if (last || d.isDirectory()) next.push(join(c, d.name));
          }
        } else {
          const p = join(c, parts[k]!);
          try {
            const s = lstatSync(p);
            if (!last && s.isSymbolicLink()) return null;
            if (last || s.isDirectory()) next.push(p);
          } catch (e) {
            if (fail(e)) return null;
          }
        }
        if (next.length > MAX_GLOB_NAMES) return null;
      }
      cur = next;
    }
    if (cur.length === 0 || bracket) cur.push(resolve(dir, text));   // 当たり 0 なら語のまま
    out.push(...cur);
    if (out.length > MAX_GLOB_NAMES) return null;
  }
  return out;
}

// SQL の DROP・TRUNCATE（文の形で。語 1 つの drop は当てない）
function isSqlDestroy(t: string): boolean {
  if (t.length > MAX_COMMAND) return true;
  return /\bdrop\s{1,64}(table|database|schema|index|view|trigger|user|role|column|if)\b/i.test(t) || /\btruncate\s{1,64}(table\s{1,64})?[A-Za-z_"`]/i.test(t);
}

// Discord のホスト（discord.md §3.2。コードの定数）。下位（ptb.・canary.・gateway.）も。大小・末尾の点・ポートを問わない（self）
const DISCORD_HOSTS = ["discord.com", "discordapp.com", "discord.gg"];
const DISCORD_HOST_RE = new RegExp(`(^|[^A-Za-z0-9-])([A-Za-z0-9-]+\\.)*(${DISCORD_HOSTS.map((h) => h.replace(/\./g, "\\.")).join("|")})(?![A-Za-z0-9-])`, "i");
const MAX_SCAN = 64 * 1024;   // 粗く読む文字列の長さ（超えた分は見ない。判定の入力は MAX_INPUT で既に切っている）
// 文字列の中に Discord のホストが在るか。%xx の復号・全角（NFKC）・URL として読んだホスト（。や \ の扱い）でも見る
function touchesDiscord(raw: string): boolean {
  const t = raw.length > MAX_SCAN ? raw.slice(0, MAX_SCAN) : raw;
  const forms = [t, t.normalize("NFKC")];
  try { forms.push(decodeURIComponent(t)); } catch { forms.push(t.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))); }
  if (forms.some((f) => DISCORD_HOST_RE.test(f))) return true;
  for (const m of t.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"<>]+/g)) {
    try {
      if (DISCORD_HOST_RE.test(new URL(m[0]).hostname)) return true;
    } catch { /* 読めない URL は上の文字列の検査だけ */ }
  }
  return false;
}
// URL のホストが Discord のホストか（WebFetch。読めない URL は文字列のまま見る）。
function isDiscordUrl(url: string): boolean {
  try {
    return touchesDiscord(new URL(url).hostname);
  } catch {
    return touchesDiscord(url);
  }
}
// Discord のホストを見ない命令（読むだけ）と、git・gh の本文の引数（PR #74 のレビュー）。ほかの命令は語の全部を見る
const DISCORD_SKIP_CMDS = ["grep", "egrep", "fgrep", "rg", "ls", "cat", "echo", "printf", "head", "tail", "wc"];
const GIT_READ_SUBS = ["log", "grep", "show", "diff"];
const BODY_OPTS = ["-m", "--message", "--body", "-b", "--title", "-t", "--notes", "-n"];
function discordWords(name: string, texts: string[], segTexts: string[]): string[] {
  if (DISCORD_SKIP_CMDS.includes(name)) return segTexts.filter((t) => !texts.includes(t));   // 包みの語・リダイレクトの先は見る
  if (name === "git" && GIT_READ_SUBS.includes(positional(texts, ["-C", "-c", "--git-dir", "--work-tree", "--namespace"])[0] ?? "")) return [];
  if (name !== "git" && name !== "gh") return segTexts;
  const out: string[] = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (BODY_OPTS.includes(t)) { i++; continue; }
    if (BODY_OPTS.some((o) => o.startsWith("--") && t.startsWith(`${o}=`))) continue;
    if (/^-m./.test(t)) continue;   // git commit -mmsg
    out.push(t);
  }
  return out;
}
// 通信する命令（引数に Discord のホストが在れば self）・解釈系（語の全部と、渡す本文）
const NET_CMDS = ["curl", "wget", "http", "https", "xh", "xhs", "nc", "ncat", "netcat", "socat", "ssh", "scp", "sftp", "websocat", "wscat", "telnet", "openssl",
  "aria2c", "lftp", "ftp"];
const INTERP_CMDS = ["node", "nodejs", "python", "python2", "python3", "perl", "ruby", "php", "deno", "bun", "lua", "Rscript", "osascript"];

// 解釈系・シェルの本文と opaque の粗い読みで self に当てる形（scope の外へ出る道。#76 のレビュー）。当たり過ぎてよい
const SELF_BODY = /cgroup\.(procs|threads)|\/sys\/fs\/cgroup|\/proc\/(\d+|self|thread-self)\/|org\.freedesktop\.systemd1|(^|[^A-Za-z0-9_-])(busctl|systemctl|systemd-run|dbus-send|gdbus)([^A-Za-z0-9_-]|$)|self-agent-next[^\s'"\/]*\.(service|scope|socket|timer|slice|target)/;
function selfInBody(t: string, at: Where): boolean {
  return SELF_BODY.test(t) || at.selfDirs.some((d) => t.includes(d)) || at.sockDirs.some((d) => t.includes(d));
}

// ---- 外のサービスの取り返しのつかない操作（remote_destroy。discord.md §3.2）----

// MCP の道具の名前の語（tool の部分を語に切り、語がこれと一致するか、これで始まるか終われば当てる。un で始まる語は除く）
const REMOTE_DESTROY_WORDS = ["delete", "remove", "destroy", "drop", "purge", "terminate", "revoke", "wipe", "erase", "uninstall", "truncate"];
// mcp__<server>__<tool> の tool の部分を語に切る（英数字でない字・大文字の境。全角は NFKC で直す。DELETEItem → delete・item）
function toolWords(tool: string): string[] {
  const at = tool.indexOf("__", 5);
  const name = (at < 0 ? tool.slice(5) : tool.slice(at + 2)).normalize("NFKC");
  const camel = (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g) ?? []).map((x) => x.toLowerCase());
  const plain = name.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x !== "");   // 大小の混ざり（dELETE・DELETEs）は大小の境で切らずにも見る
  return [...camel, ...plain];
}
function isDestroyWord(w: string): boolean {
  if (REMOTE_DESTROY_WORDS.includes(w)) return true;
  if (w.startsWith("un") && !w.startsWith("uninstall")) return false;   // undelete・undrop
  return REMOTE_DESTROY_WORDS.some((x) => w.startsWith(x) || w.endsWith(x));   // deleteall・batchdelete・softdelete・dropdb
}
function mcpRemoteDestroy(tool: string): boolean {
  return toolWords(tool).some(isDestroyWord);
}
// MCP の入力: 最上位の文字列の値が語の一覧と一致（{action:"delete"}）・HTTP の方法の鍵が DELETE
const METHOD_KEYS = ["method", "http_method", "httpmethod", "verb", "request_method"];
const ACTION_KEYS = ["action", "operation", "op", "method", "command"];
function mcpInputRemoteDestroy(input: Record<string, unknown>, all: { key: string; value: string }[]): boolean {
  const word = (v: unknown): boolean => typeof v === "string" && REMOTE_DESTROY_WORDS.includes(v.trim().toLowerCase());
  if (Object.values(input).some(word)) return true;
  // 2 段目は action などの鍵だけ（{params:{action:"delete"}}）
  for (const v of Object.values(input)) {
    if (v && typeof v === "object" && !Array.isArray(v) && Object.entries(v).some(([k, x]) => ACTION_KEYS.includes(k.toLowerCase()) && word(x))) return true;
  }
  return all.some(({ key, value }) => METHOD_KEYS.includes(key.toLowerCase()) && value.trim().toUpperCase() === "DELETE");
}

// 大域オプションの値（vals）を飛ばした位置引数と、最初の depth 個の位置引数より前に、値を取るか分からないオプション（= の無い知らない物）が在ったか
function leadWords(texts: string[], vals: string[], flags: string[], depth: number): { pos: string[]; unsure: boolean } {
  const pos: string[] = [];
  let unsure = false;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (t === "--") { pos.push(...texts.slice(i + 1)); break; }
    if (!t.startsWith("-") || t === "-") { pos.push(t); continue; }
    if (vals.includes(t)) { i++; continue; }
    if (pos.length < depth && !t.includes("=") && !flags.includes(t) && !vals.includes(t.slice(0, 2))) unsure = true;
  }
  return { pos, unsure };
}
// HTTP の方法の値（-X DELETE・-XDELETE・--request DELETE・--request=DELETE・--method DELETE・--method=DELETE）。束の中の -X も
function methodsOf(texts: string[], short: string | null, long: string[]): string[] {
  const out: string[] = [];
  texts.forEach((t, k) => {
    let v: string | undefined;
    const name = t.split("=")[0]!;
    if (t.startsWith("--") && long.some((l) => longIs(name, l))) v = t.includes("=") ? t.slice(t.indexOf("=") + 1) : texts[k + 1];
    else if (short && /^-[^-]/.test(t) && t.includes(short)) {   // 前の字が値を取る物（-oXfile）でも当てる側に倒す
      const at = t.indexOf(short);
      v = at < t.length - 1 ? t.slice(at + 1) : texts[k + 1];
    }
    if (v !== undefined) out.push(v.toUpperCase());
  });
  return out;
}
// URL の道（パス）の語に語の一覧が在るか（curl -X POST https://x/items/1/delete）
function urlPathHasDestroy(texts: string[]): boolean {
  return texts.some((t) => {
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(t)) return false;
    let path: string;
    try { path = new URL(t).pathname; } catch { path = t.replace(/^[^:]+:\/\/[^/]*/, ""); }
    return (path.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).some((w) => REMOTE_DESTROY_WORDS.includes(w.toLowerCase()));
  });
}
const CURL_DATA = ["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--json", "-F", "--form", "--form-string", "-T", "--upload-file"];
const KUBECTL_VALS = ["-n", "--namespace", "--context", "--cluster", "--kubeconfig", "-s", "--server", "--user", "--token", "--as", "--as-group", "--as-uid",
  "--request-timeout", "--certificate-authority", "--client-certificate", "--client-key", "--cache-dir", "--tls-server-name", "-v", "--v", "--log-file", "--profile", "--profile-output"];
const KUBECTL_FLAGS = ["--insecure-skip-tls-verify", "--match-server-version", "--warnings-as-errors", "--disable-compression"];
const HELM_VALS = ["-n", "--namespace", "--kube-context", "--kubeconfig", "--kube-apiserver", "--kube-token", "--kube-as-user", "--kube-as-group", "--kube-ca-file",
  "--kube-tls-server-name", "--registry-config", "--repository-cache", "--repository-config", "--burst-limit", "--qps"];
const AWS_VALS = ["--profile", "--region", "--output", "--endpoint-url", "--query", "--color", "--ca-bundle", "--cli-read-timeout", "--cli-connect-timeout", "--cli-binary-format"];
const AWS_FLAGS = ["--debug", "--no-verify-ssl", "--no-paginate", "--no-sign-request", "--no-cli-pager", "--cli-auto-prompt", "--no-cli-auto-prompt"];
const PULUMI_VALS = ["-C", "--cwd", "-s", "--stack", "--color", "--tracing", "--logflow", "-v", "--verbose"];
const CDK_VALS = ["-a", "--app", "-c", "--context", "-p", "--plugin", "--profile", "-r", "--role-arn", "-o", "--output", "--ca-bundle-path", "--proxy"];
const DOCKER_VALS = ["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"];
// 削除を副コマンドの語（: で区切った一節も。heroku apps:destroy・netlify sites:delete）で受ける SaaS の CLI
const SAAS_CMDS = ["fly", "flyctl", "vercel", "heroku", "supabase", "netlify", "wrangler"];
const SAAS_WORDS = ["destroy", "remove", "delete", "rm"];
const TF_CMDS = ["terraform", "tofu", "terragrunt"];
// 表の命令の名前（opaque の粗い読みで使う）
const REMOTE_CMDS = ["gh", "curl", "wget", "http", "https", "xh", "xhs", "aws", "gcloud", "az", "kubectl", "helm", ...TF_CMDS, "pulumi", "cdk", "docker", "docker-compose",
  "npm", "pnpm", "yarn", ...SAAS_CMDS];

// name は剥がした後の名前、texts はその後ろの語（大域オプションも含む）
function cliRemoteDestroy(name: string, texts: string[]): boolean {
  switch (name) {
    case "gh": {
      const p = positional(texts, ["-R", "--repo"]);
      const [sub, sub2] = p;
      if (sub === "api") {
        if (methodsOf(texts, "X", ["method"]).includes("DELETE")) return true;
        // graphql の本文の mutation の最初の field が delete・remove・archive で始まる
        return p.includes("graphql") && /\bmutation\b[^{]*\{\s*(delete|remove|archive)/i.test(texts.join(" "));
      }
      // gh <組> delete（repo・release・secret・variable・label・gist・codespace・run・cache・issue など）・release delete-asset・project item-delete
      return sub2 === "delete" || sub2 === "delete-asset" || (sub === "project" && sub2 !== undefined && sub2.endsWith("-delete"))
        || ((sub === "secret" || sub === "variable") && sub2 === "remove")
        || (sub === "repo" && (sub2 === "deploy-key" || sub2 === "autolink") && p[2] === "delete")
        || (sub === "pr" && sub2 === "close" && texts.some((t) => longIs(t, "delete-branch") || shortHas(t, "d")));
    }
    case "curl": {
      const m = methodsOf(texts, "X", ["request"]);
      if (m.includes("DELETE")) return true;
      const writes = m.some((x) => x !== "GET" && x !== "HEAD") || texts.some((t) => CURL_DATA.includes(t.split("=")[0]!) || /^-[dFT]./.test(t));
      return writes && urlPathHasDestroy(texts);
    }
    case "wget": return methodsOf(texts, null, ["method"]).includes("DELETE");
    case "http": case "https": case "xh": case "xhs":   // HTTPie・xh: 位置引数のどこかの DELETE（-a a:b DELETE url）
      return positional(texts).some((t) => t.toUpperCase() === "DELETE");
    case "aws": {
      const r = leadWords(texts, AWS_VALS, AWS_FLAGS, 2);
      const op = (t: string | undefined): boolean => t !== undefined
        && (/^(delete|terminate|remove|deregister|purge|batch-delete)-/.test(t) || t === "schedule-key-deletion");
      const s3 = (k: number): boolean => r.pos[k] === "s3"
        && (["rm", "rb"].includes(r.pos[k + 1] ?? "") || (r.pos[k + 1] === "sync" && texts.some((t) => t === "--delete")));
      return op(r.pos[1]) || s3(0) || (r.unsure && r.pos.some((t, k) => op(t) || s3(k)));
    }
    case "gcloud": {   // 組の深さが決まらないので、位置引数のどこかに delete・destroy・storage … rm
      const p = positional(texts);
      return p.includes("delete") || p.includes("destroy") || (p.includes("storage") && p.slice(p.indexOf("storage") + 1).includes("rm"));
    }
    case "az":
      return positional(texts).some((t) => t === "delete" || t.startsWith("delete-") || t === "purge");
    case "kubectl": {
      const r = leadWords(texts, KUBECTL_VALS, KUBECTL_FLAGS, 1);
      return r.pos[0] === "delete" || (r.unsure && r.pos.includes("delete"));
    }
    case "helm": {
      const r = leadWords(texts, HELM_VALS, [], 1);
      const del = ["uninstall", "delete", "del", "un"];
      return del.includes(r.pos[0] ?? "") || (r.unsure && r.pos.some((t) => del.includes(t)));
    }
    case "terraform": case "tofu": case "terragrunt": {   // 大域オプションは -chdir=x の形だけ
      let p = positional(texts);
      if (name === "terragrunt" && (p[0] === "run-all" || p[0] === "run")) p = p.slice(1);
      return p[0] === "destroy" || (p[0] === "apply" && texts.some((t) => t === "-destroy" || t === "--destroy"))
        || (p[0] === "state" && p[1] === "rm") || (p[0] === "workspace" && p[1] === "delete");
    }
    case "pulumi": case "cdk": {
      const r = leadWords(texts, name === "pulumi" ? PULUMI_VALS : CDK_VALS, [], 1);
      const del = name === "pulumi" ? ["destroy", "down"] : ["destroy"];
      return del.includes(r.pos[0] ?? "") || (r.unsure && r.pos.some((t) => del.includes(t)));
    }
    case "docker": {
      const [sub, sub2] = positional(texts, DOCKER_VALS);
      const volumes = texts.some((t) => t === "-v" || longIs(t, "volumes") || /^-[^-]*v/.test(t));
      return (sub === "volume" && (sub2 === "rm" || sub2 === "remove" || sub2 === "prune")) || (sub === "system" && sub2 === "prune")
        || (sub === "image" && sub2 === "prune" && texts.some((t) => longIs(t, "all") || shortHas(t, "a")))
        || (sub === "compose" && positional(texts, [...DOCKER_VALS, "-f", "--file", "-p", "--project-name", "--env-file", "--profile"]).includes("down") && volumes);
    }
    case "docker-compose":
      return positional(texts, ["-f", "--file", "-p", "--project-name", "--env-file", "--profile"]).includes("down")
        && texts.some((t) => t === "-v" || longIs(t, "volumes") || /^-[^-]*v/.test(t));
    case "npm": case "pnpm": case "yarn":
      return positional(texts, ["--prefix", "-w", "--workspace", "-C", "--dir", "--filter", "-F", "--cwd"])[0] === "unpublish";
  }
  if (SAAS_CMDS.includes(name)) return positional(texts).some((t) => t.split(":").some((x) => SAAS_WORDS.includes(x)));
  return false;
}

// パッケージを走らせる包み（npx・bunx・pnpm exec|dlx|<bin>・yarn dlx|<bin>・npm exec|x・uvx・pipx run）の中の命令の語。無ければ null
const PKG_BINS: Record<string, string> = { "aws-cdk": "cdk", awscli: "aws", "netlify-cli": "netlify", "firebase-tools": "firebase", "@pulumi/pulumi": "pulumi" };
const RUNNER_VALS = ["-p", "--package", "--from", "--with", "--python", "--spec", "--prefix", "-w", "--workspace", "-C", "--dir", "--filter", "-F", "--cwd"];
function runnerInner(name: string, texts: string[]): string[] | null {
  let i = 0;
  const skip = (): void => {
    while (i < texts.length && texts[i]!.startsWith("-") && texts[i] !== "--") i += RUNNER_VALS.includes(texts[i]!) ? 2 : 1;
    if (texts[i] === "--") i++;
  };
  skip();
  if (name === "npx" || name === "bunx" || name === "uvx") { /* 次の語が命令 */ }
  else if (name === "bun") { if (texts[i] !== "x") return null; i++; skip(); }
  else if (name === "pipx") { if (texts[i] !== "run") return null; i++; skip(); }
  else if (name === "npm") { if (texts[i] !== "exec" && texts[i] !== "x") return null; i++; skip(); }
  else if (name === "pnpm" || name === "yarn") { if (texts[i] === "exec" || texts[i] === "dlx") { i++; skip(); } }
  else return null;
  if (i >= texts.length) return null;
  const pkg = texts[i]!.replace(/(.)@[^/]*$/, "$1");   // 版を外す（wrangler@3・@scope/x@1）
  const bin = PKG_BINS[pkg] ?? basename(pkg);
  return [bin, ...texts.slice(i + 1)];
}

// ---- 読めない（opaque）時の粗い読み。当たり過ぎてよい（カードが増えるだけ）----
const COARSE_DESTROY = /(^|[^A-Za-z0-9])(delete|destroy|remove|rm|rb|uninstall|unpublish|prune|purge|del|down|terminate|deregister)([^A-Za-z]|$)/i;
const COARSE_SELF = /(^|[^A-Za-z0-9_.-])(systemd-run|systemctl|busctl|dbus-send|gdbus|qdbus|loginctl|machinectl|run0|nsenter|unshare|cgexec|socat|ssh)([^A-Za-z0-9_-]|$)|\/run\/user\/\d+\/(bus|systemd)|\bsan(\.ts)?\s+(approve|deny|answer|project|device)\b|\bclaude\s+(mcp|plugin|plugins|config|install|update|setup-token|login|logout)\b/;
const COARSE_DANGER = [/(^|[^A-Za-z0-9_-])rm\s+([^;&|\n]*\s)?(-[A-Za-z]*[rR]|--recursive)/, /git\s+push\b[^;&|\n]*(\s--force|\s--delete|\s--mirror|\s-[A-Za-z]*[fd]\b|\s\+|\s:)/,
  /reset\s+--hard/, /git\s+clean\s+[^;&|\n]*-[A-Za-z]*f/, /\bsudo\b/, /\bgh\s+repo\s+delete\b/, /\s-delete\b/, /\bbranch\s+-[A-Za-z]*D/];
function coarse(raw: string, st: State): void {
  const t = raw.length > MAX_SCAN ? raw.slice(0, MAX_SCAN) : raw;
  for (const name of REMOTE_CMDS) {
    const re = new RegExp(`(^|[^A-Za-z0-9_.-])${name.replace(/[-.]/g, "\\$&")}(?![A-Za-z0-9_-])`, "g");
    for (const m of t.matchAll(re)) {
      if (COARSE_DESTROY.test(t.slice(m.index + m[0].length, m.index + m[0].length + 200))) { hit(st.acc, "remote_destroy"); break; }
    }
  }
  if (touchesDiscord(t) || COARSE_SELF.test(t) || selfInBody(t, st.at) || st.at.selfDirs.some((d) => t.includes(d)) || st.at.sockDirs.some((d) => t.includes(d))
    || touchesSelf(t.split(/\s+/), st.at.port)) hit(st.acc, "self");
  if (SECRET_TOKENS.some((x) => t.includes(x)) || HOME_SECRETS.some((x) => t.includes(x)) || t.includes("/proc/") || st.at.secrets.some((d) => t.includes(d))) hit(st.acc, "secret");
  if (COARSE_DANGER.some((re) => re.test(t)) || isSqlDestroy(t.slice(0, MAX_COMMAND))) st.acc.danger = true;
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

// 語の中に、自分のソケットの置き場か、systemd・D-Bus のソケット（/run/user/<uid>/bus・/run/user/<uid>/systemd/）を含むか（UNIX-CONNECT:<パス> の形も。#50）
function touchesBus(t: string, at: Where): boolean {
  return /\/run\/user\/\d+\/(bus|systemd)(\/|$|[^A-Za-z0-9_.-])/.test(t) || at.sockDirs.some((d) => t.includes(d));
}

// 語の全部に当てる検査: パスの先（secret・self）、自分の待ち受け、0.0.0.0、SQL の消去。
// names はグロブを展開した名前（expandGlob）。在れば語の代わりに、名前の 1 つずつをグロブでない 1 語として見る
function checkWord(w: Word, st: State, names: string[] | null = null): void {
  if (hasBrace(w.uq)) opaque("ブレース展開");
  const t = w.text;
  if (names) for (const n of names) checkPath(n, "\0".repeat(n.length), st, false);
  else checkPath(t, w.uq, st, false);
  const eq = t.indexOf("=");
  if (eq >= 0) checkPath(t.slice(eq + 1), w.uq.slice(eq + 1), st, false);   // --opt=値・of=値
  if (t.includes("0.0.0.0") || t.includes("[::]")) hit(st.acc, "listen");
  if (isSqlDestroy(t)) hit(st.acc, "destroy", true);
}

// 書き込み系のうち、危険の印（AUTORUN）を見る先。rm・chmod・tee は語の全部、cp・mv・ln・install は行き先だけ、dd は of= だけ
// 書き込み系のうち、語の全部に危険の印を見る物。cp・mv・ln・install は行き先だけ（readDest）、dd は of= だけ
const AUTORUN_ALL = ["rm", "chmod", "tee", "touch", "mkdir", "truncate", "chown", "chgrp", "unlink", "shred"];
const DEST_CMDS = ["cp", "mv", "ln", "install"];
// cp・mv・ln・install の値を取る短いオプションと長いオプション（行き先の -t は別に読む）
const DEST_SHORT_VALS: Record<string, string> = { cp: "St", mv: "St", ln: "St", install: "StmogZ" };
const DEST_LONG_VALS = ["suffix", "target-directory", "mode", "owner", "group", "strip-program", "no-preserve", "context"];

type DestArg = { text: string; uq: string; w: Word };
// cp・mv・ln・install の語を読む。行き先（-t の値。くっつけた -t/x・--t=x・--target x も）と位置の語（値を取るオプションの値を除く）。
// dirs は install -d（位置の語が全部、作るフォルダ）
function readDest(name: string, args: Word[]): { targets: DestArg[]; pos: Word[]; dirs: boolean } {
  const targets: DestArg[] = [];
  const pos: Word[] = [];
  let dirs = false;
  const shortVals = DEST_SHORT_VALS[name]!;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === "--") { pos.push(...args.slice(i + 1)); break; }
    if (!t.startsWith("-") || t === "-") { pos.push(w); continue; }
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const nm = t.slice(2, eq < 0 ? undefined : eq);
      if (name === "install" && nm.length >= 3 && "directory".startsWith(nm)) dirs = true;
      const full = DEST_LONG_VALS.find((f) => nm.length > 0 && f.startsWith(nm));
      const isTarget = nm.length > 0 && "target-directory".startsWith(nm) && !DEST_LONG_VALS.some((f) => f !== "target-directory" && f.startsWith(nm));
      if (eq >= 0) {
        if (isTarget) targets.push({ text: t.slice(eq + 1), uq: w.uq.slice(eq + 1), w });
        continue;
      }
      if (full === undefined) continue;   // 値を取らない長いオプション
      const v = args[++i];
      if (v && isTarget) targets.push({ text: v.text, uq: v.uq, w: v });
      continue;
    }
    for (let k = 1; k < t.length; k++) {   // 短いオプションの束（-at /etc・-t/etc・-vt /etc）
      const c = t[k]!;
      if (name === "install" && c === "d") dirs = true;
      if (!shortVals.includes(c)) continue;
      const rest = t.slice(k + 1);
      if (rest !== "") {
        if (c === "t") targets.push({ text: rest, uq: w.uq.slice(k + 1), w });
      } else {
        const v = args[++i];
        if (v && c === "t") targets.push({ text: v.text, uq: v.uq, w: v });
      }
      break;
    }
  }
  return { targets, pos, dirs };
}
const WRITE_CMDS = ["rm", "mv", "cp", "tee", "ln", "chmod", "chown", "chgrp", "mkdir", "touch", "dd", "truncate", "install", "rmdir", "unlink", "shred"];
// xargs の先に来てよい物（標準入力から来る語で命令が変わらない）
const XARGS_OK = ["grep", "rg", "cat", "head", "tail", "wc", "ls", "echo", "printf", "stat", "file", "basename", "dirname", "realpath", "sort", "du", "diff"];   // uniq は入れない（足した 2 つ目が出力先）
const MCP_DEPLOY = /deploy|merge|push|publish|delete|destroy|rollback|restart|stop/i;
const SYSTEMCTL_BAD = ["stop", "restart", "disable", "kill", "mask", "edit", "kill-user", "kill-session", "terminate-user", "terminate-session",
  "poweroff", "reboot", "halt", "isolate", "start", "enable", "link", "daemon-reexec", "set-environment", "import-environment", "try-restart", "reload-or-restart"];
const SAN_SUBS = ["approve", "deny", "answer", "project", "device"];
// 作業セッションの scope（san-*.scope）の外へ出られる命令（#50。self）。要求元の見分け（§5.5 の 5）を外せるので、必ず訊く
const SCOPE_ALWAYS = ["systemd-run", "dbus-send", "qdbus", "dbus-launch", "dbus-run-session", "machinectl", "run0", "pkexec", "at", "batch",
  "nsenter", "unshare", "cgexec", "cgcreate", "cgclassify", "ssh", "socat", "ncat", "lxc", "incus"];
// 副コマンドで決まる物は、読むだけの副コマンドの表に無ければ当てる（無い副コマンド・値を取るオプションの読み違いも、当てる側に倒す）
// vals は値を取るオプション、flags は値を取らないオプション。副コマンドの前にどちらでもないオプション（= の無い物）が在れば当てる
const SCOPE_READ: Record<string, { subs: string[]; vals: string[]; flags: string[]; none: boolean }> = {
  systemctl: {
    subs: ["status", "show", "cat", "list-units", "list-unit-files", "list-sockets", "list-timers", "list-jobs", "list-dependencies", "list-paths",
      "list-automounts", "list-machines", "is-active", "is-enabled", "is-failed", "is-system-running", "show-environment", "get-default", "help"],
    vals: ["-t", "--type", "-p", "--property", "-P", "-M", "--machine", "-H", "--host", "-n", "--lines", "-o", "--output", "--state", "--root"],
    flags: ["--user", "--system", "--global", "--no-pager", "--no-legend", "-a", "--all", "-l", "--full", "-q", "--quiet", "--failed", "--plain", "--value",
      "--no-ask-password", "-r", "--recursive", "--reverse", "--after", "--before", "--show-types", "-h", "--help", "--version"],
    none: true,   // systemctl だけは list-units
  },
  loginctl: {
    subs: ["list-sessions", "list-users", "list-seats", "show-session", "show-user", "show-seat", "session-status", "user-status", "seat-status", "help"],
    vals: ["-p", "--property", "-P", "-M", "--machine", "-H", "--host", "-n", "--lines", "-o", "--output"],
    flags: ["--no-pager", "--no-legend", "-a", "--all", "-l", "--full", "-q", "--quiet", "--value", "--no-ask-password", "-h", "--help", "--version"],
    none: true,
  },
  busctl: {
    subs: ["list", "status", "tree", "introspect", "get-property", "monitor", "capture", "wait", "help"],
    vals: ["-M", "--machine", "-H", "--host", "--address", "--match", "--timeout", "--json"],
    flags: ["--user", "--system", "--no-pager", "--no-legend", "-j", "-l", "--full", "-q", "--quiet", "--verbose", "--show-machine", "--unique", "--acquired",
      "--activatable", "-h", "--help", "--version"],
    none: true,
  },
  gdbus: { subs: ["introspect", "monitor", "wait", "help"], vals: [], flags: [], none: false },
  // tmux は Server の側（scope の外）で命令を走らせる。読むだけの物も #(…) の書式で走るので別に見る
  tmux: {
    subs: ["ls", "list-sessions", "list-windows", "lsw", "list-panes", "lsp", "list-clients", "lsc", "list-buffers", "lsb", "list-keys", "lsk",
      "list-commands", "lscm", "has-session", "has", "capture-pane", "capturep", "display-message", "display", "show-options", "show",
      "show-window-options", "showw", "show-environment", "showenv", "show-buffer", "showb", "show-messages", "showmsgs", "info", "server-info"],
    vals: ["-L", "-S", "-f", "-T"],
    flags: ["-2", "-u", "-v"],
    none: false,   // tmux だけは new-session
  },
};

// 命令が scope の外へ出られる形か（name は剥がした後の名前、texts はその後ろの語）。
function escapesScope(name: string, texts: string[]): boolean {
  if (SCOPE_ALWAYS.includes(name)) return true;
  if (name === "crontab") return !(texts.length === 1 && texts[0] === "-l");
  if (name === "screen") return texts.some((t) => shortHas(t, "XQ"));   // 在るセッションへ命令を送る
  const r = SCOPE_READ[name];
  if (!r) return false;
  let sub: string | undefined;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i]!;
    if (t === "--") { sub = texts[i + 1]; break; }
    if (!t.startsWith("-") || t === "-") { sub = t; break; }
    if (r.vals.includes(t)) { i++; continue; }
    if (t.startsWith("--") ? t.includes("=") || r.flags.includes(t)
      : r.vals.includes(t.slice(0, 2)) || [...t.slice(1)].every((c) => r.flags.includes(`-${c}`))) continue;   // -Mx・束ねた -aq
    return true;   // 知らないオプション（値を取るかが分からず、副コマンドを読み違える）
  }
  if (sub === undefined) return !r.none;
  if (!r.subs.includes(sub)) return true;
  if (name === "tmux") {
    const at = texts.indexOf(sub);
    if (texts.slice(0, at).some((t) => shortHas(t, "c"))) return true;   // tmux -c 命令
    if (texts.some((t) => t.includes("#(") || t.includes(";"))) return true;   // 書式の #(命令)・; で続けた命令
    if ((sub === "display-message" || sub === "display") && (!texts.includes("-p") || texts.slice(at + 1).some((t) => shortHas(t, "I")))) return true;   // -I は入力を送る
  }
  return false;
}

// 書くと scope の外へ出られる先（cgroup の置き場・/proc の下・cgroup.procs という名前。#50）
function isScopeWrite(abs: string, real: string): boolean {
  return [abs, real].some((p) => under(p, "/sys/fs/cgroup") || under(p, "/proc") || basename(p) === "cgroup.procs");
}

// claude の副コマンドのうち、MCP・設定・プラグイン・本体・サインインを変える物（#43。self）。語は位置引数だけで見る
const CLAUDE_MCP_SUBS = ["add", "add-json", "add-from-claude-desktop", "remove", "reset-project-choices"];
const CLAUDE_TOP_SUBS = ["install", "update", "setup-token", "login", "logout"];
// 起点の語。どれかの語（オプションの値も）がこれなら、mcp の読むだけの形を除いて self（claude -p mcp add x も。#50）
const CLAUDE_STARTS = ["mcp", "plugin", "plugins", "config", "auth", ...CLAUDE_TOP_SUBS];
// 本文を取るオプション（直後の 1 語の展開は見ない）
const CLAUDE_BODY_OPTS = ["-p", "--print", "--append-system-prompt", "--system-prompt"];

// claude の後ろの語 ws が自分を変えうるか。値を飛ばして読まず、厳しい側に倒す
function claudeChangesSelf(ws: Word[]): boolean {
  // 展開（lit でない語・グロブ）は、本文のオプションの直後の 1 語と --opt=値 を除いて self（claude --model x `echo mcp` add y）
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    if (CLAUDE_BODY_OPTS.includes(w.text)) { i++; continue; }
    if (/^--[^=]+=/.test(w.text)) continue;
    if (!w.lit || isGlob(w.uq)) return true;
  }
  const texts = ws.map((w) => w.text);
  const starts = texts.filter((t) => CLAUDE_STARTS.includes(t));
  if (starts.length === 0) return false;
  if (starts.some((t) => t !== "mcp")) return true;
  return texts.slice(texts.indexOf("mcp") + 1).some((t) => CLAUDE_MCP_SUBS.includes(t));   // claude mcp list・get は読むだけ
}
// パッケージを走らせる命令（npx @anthropic-ai/claude-code・pnpm dlx・npm exec）
const CLAUDE_RUNNERS = ["npx", "bunx", "pnpx", "pnpm", "yarn", "npm", "bun"];
const isClaudeCmd = (t: string): boolean => basename(t) === "claude" || /^@anthropic-ai\/claude-code(@[^/]*)?$/.test(t);

// ---- 通す型: 命令ごとの「通す引数の表」（§5.3）。表に無い引数が 1 つでも在れば通さない（訊く）----

// 位置引数の種類。read = 読むパス、text = パスでない語（型・名前・版）、plus = + で始まる語（date の書式）
type Kind = "read" | "text" | "plus";
type ArgSpec = {
  short?: string;      // 値を取らない短いオプション（束ねてよい: -la）
  shortVal?: string;   // 値を次の語に取る短いオプション（束の最後に置いてよい: -rn の n は不可、-ne x は可）
  attach?: string;     // shortVal のうち、値をくっつけて書いてよい物（-n5・-A3）
  exact?: string[];    // そのままの形で通す語（--all・-vv・-uno）。"=" で終わる物は「= の後に任意の値」
  longVal?: string[];  // 値を次の語に取る長いオプション（--max-count 5）。= 形は exact に書いた時だけ
  num?: boolean;       // -20 の形（行の数）
  pos?: Kind[];        // 前から順の位置引数の種類
  rest?: Kind;         // それより後の位置引数の種類。無ければ取らない
  script?: string[];   // これらのオプションが在れば、pos の最初（型・台本）は無い（grep -e・rg --files・sed -e）
  any?: boolean;       // 語を全部ただの文字として扱う命令（echo など。ファイルを開かない）
};

const SPECS: Record<string, ArgSpec> = {
  ls: { short: "1aAbBcCdfFgGhHiklLmnNopqQrRsStuUvxXZ", exact: ["--all", "--almost-all", "--human-readable", "--recursive", "--reverse", "--classify", "--directory",
    "--color", "--color=auto", "--color=never", "--color=always", "--group-directories-first", "--full-time", "--inode", "--size", "--numeric-uid-gid", "--sort=time", "--sort=size"], rest: "read" },
  cat: { short: "AbeEnstTuv", exact: ["--number", "--number-nonblank", "--show-all", "--show-ends", "--show-tabs", "--squeeze-blank"], rest: "read" },
  head: { short: "qvz", shortVal: "nc", attach: "nc", num: true, exact: ["--quiet", "--silent", "--verbose", "--zero-terminated", "--lines=", "--bytes="], longVal: ["--lines", "--bytes"], rest: "read" },
  tail: { short: "qvz", shortVal: "nc", attach: "nc", num: true, exact: ["--quiet", "--silent", "--verbose", "--zero-terminated", "--lines=", "--bytes="], longVal: ["--lines", "--bytes"], rest: "read" },
  wc: { short: "clmwL", exact: ["--lines", "--words", "--bytes", "--chars", "--max-line-length"], rest: "read" },
  grep: { short: "iyvwxcLlnhHsqoEFGPrRzaIUTbZ", shortVal: "emABC", attach: "mABC", script: ["-e", "--regexp"],
    exact: ["--ignore-case", "--invert-match", "--word-regexp", "--line-regexp", "--count", "--files-with-matches", "--files-without-match", "--line-number",
      "--no-filename", "--with-filename", "--only-matching", "--quiet", "--silent", "--extended-regexp", "--fixed-strings", "--basic-regexp", "--perl-regexp",
      "--recursive", "--dereference-recursive", "--text", "--null", "--no-messages", "--color", "--colour", "--color=auto", "--color=never", "--color=always",
      "--include=", "--exclude=", "--exclude-dir=", "--max-count=", "--context=", "--after-context=", "--before-context="],
    longVal: ["--regexp", "--include", "--exclude", "--exclude-dir", "--max-count", "--context", "--after-context", "--before-context"], pos: ["text"], rest: "read" },
  rg: { short: "iSsvwxcnNlHIoFUuLP.ab0p", shortVal: "egtTmABCM", attach: "mABCM", script: ["-e", "--regexp", "--files"],
    exact: ["--ignore-case", "--smart-case", "--case-sensitive", "--invert-match", "--word-regexp", "--line-regexp", "--count", "--count-matches", "--line-number",
      "--no-line-number", "--files-with-matches", "--files-without-match", "--files", "--hidden", "--no-ignore", "--no-ignore-vcs", "--fixed-strings",
      "--only-matching", "--json", "--vimgrep", "--heading", "--no-heading", "--with-filename", "--no-filename", "--multiline", "--follow", "--text",
      "--color=never", "--color=auto", "--color=always", "--glob=", "--iglob=", "--type=", "--type-not=", "--max-count=", "--max-depth=", "--context=",
      "--after-context=", "--before-context=", "--sort=path", "--stats", "--pretty"],
    longVal: ["--regexp", "--glob", "--iglob", "--type", "--type-not", "--max-count", "--max-depth", "--context", "--after-context", "--before-context"], pos: ["text"], rest: "read" },
  pwd: { short: "LP" },
  which: { short: "as", rest: "text" },
  stat: { short: "Lt", shortVal: "c", exact: ["--dereference", "--terse", "--format=", "--printf="], longVal: ["--format", "--printf"], rest: "read" },
  du: { short: "achkmsbxSL0", shortVal: "d", attach: "d", exact: ["--summarize", "--human-readable", "--all", "--total", "--apparent-size", "--max-depth="], longVal: ["--max-depth"], rest: "read" },
  df: { short: "ahHiklPT", exact: ["--human-readable", "--print-type", "--inodes", "--all", "--local"], rest: "read" },
  date: { short: "uRI", shortVal: "d", exact: ["--utc", "--universal", "--rfc-email", "--iso-8601", "--iso-8601=date", "--iso-8601=seconds", "--iso-8601=ns",
    "--rfc-3339=date", "--rfc-3339=seconds", "--rfc-3339=ns", "--date=", "-Iseconds", "-Idate", "-Ins"], longVal: ["--date"], pos: ["plus"] },
  sort: { short: "bdfgiMhnRrsuVcCz", shortVal: "kt", attach: "kt", exact: ["--numeric-sort", "--reverse", "--unique", "--human-numeric-sort", "--version-sort",
    "--ignore-case", "--stable", "--general-numeric-sort", "--month-sort", "--check", "--ignore-leading-blanks", "--dictionary-order", "--zero-terminated",
    "--key=", "--field-separator="], longVal: ["--key", "--field-separator"], rest: "read" },
  uniq: { short: "cdDiuz", shortVal: "fsw", attach: "fsw", exact: ["--count", "--repeated", "--unique", "--ignore-case", "--zero-terminated"], pos: ["read"] },
  cut: { short: "snz", shortVal: "bcdf", attach: "bcdf", exact: ["--complement", "--only-delimited", "--zero-terminated", "--fields=", "--delimiter=", "--characters=",
    "--bytes=", "--output-delimiter="], longVal: ["--fields", "--delimiter", "--characters", "--bytes"], rest: "read" },
  tr: { short: "cCdst", pos: ["text", "text"] },
  realpath: { short: "emsqLPz", exact: ["--relative-to=", "--relative-base=", "--canonicalize-existing", "--canonicalize-missing", "--no-symlinks", "--quiet"], rest: "read" },
  file: { short: "bLhiNk", exact: ["--brief", "--mime", "--mime-type", "--mime-encoding", "--dereference", "--no-dereference", "--keep-going"], rest: "read" },
  diff: { short: "uqiwbBaNsEtpyr", shortVal: "U", attach: "U", exact: ["--unified", "--unified=", "--brief", "--ignore-case", "--ignore-all-space", "--ignore-space-change",
    "--ignore-blank-lines", "--recursive", "--new-file", "--text", "--side-by-side", "--report-identical-files", "--color", "--color=auto", "--color=never", "--color=always"],
    pos: ["read", "read"] },
  sed: { short: "nErsz", shortVal: "e", script: ["-e"], pos: ["text"], rest: "read" },
  echo: { any: true }, printf: { any: true }, true: { any: true }, false: { any: true },
  basename: { any: true }, dirname: { any: true }, sleep: { any: true },
};
SPECS.egrep = SPECS.grep!;
SPECS.fgrep = SPECS.grep!;

// test・[ の通す語（演算子）。これ以外の - で始まる語（-v・-R など）は訊く
const TEST_OPS = ["-e", "-f", "-d", "-s", "-r", "-w", "-x", "-n", "-z", "-L", "=", "==", "!=", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "!", "-a", "-o"];
function testPasses(name: string, ws: Word[]): boolean {
  let words = ws;
  if (name === "[") {
    if (words.at(-1)?.text !== "]") return false;
    words = words.slice(0, -1);
  }
  return words.every((w) => {
    const t = w.text;
    if (!w.lit || t.includes("$(") || t.includes("`") || (t.includes("[") && t.includes("$"))) return false;   // -v 'a[$(…)]' の添字は走る
    return TEST_OPS.includes(t) || !t.startsWith("-") || t === "-";
  });
}

// git の読むだけの副コマンド（大域オプションの後の語の並びで引く）
const GIT_DIFF_SHORT = "pRwbsuMc";
const GIT_DIFF_EXACT = ["--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--color", "--no-color", "--color=always", "--color=never", "--color=auto",
  "--word-diff", "--check", "--patch", "--no-patch", "--minimal", "--patience", "--histogram", "--ignore-all-space", "--ignore-space-change", "--no-ext-diff",
  "--no-textconv", "--raw", "--summary", "--compact-summary", "--stat=", "--unified=", "--diff-filter=", "--relative", "--abbrev", "--full-index", "--no-renames",
  "--find-renames"];
const GIT_SPECS: Record<string, ArgSpec> = {
  status: { short: "sbvz", exact: ["--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "--long", "--verbose", "--ignored", "--show-stash",
    "--untracked-files=no", "--untracked-files=normal", "--untracked-files=all", "-uno", "-unormal", "-uall", "--ignore-submodules", "--ignore-submodules=all",
    "--ignore-submodules=dirty", "--ignore-submodules=untracked", "--ahead-behind", "--no-ahead-behind"], rest: "read" },
  diff: { short: GIT_DIFF_SHORT, shortVal: "U", attach: "U", exact: [...GIT_DIFF_EXACT, "--cached", "--staged", "--merge-base", "--exit-code", "--quiet"], rest: "read" },
  log: { short: GIT_DIFF_SHORT + "m", shortVal: "n", attach: "n", num: true,
    exact: [...GIT_DIFF_EXACT, "--oneline", "--graph", "--all", "--decorate", "--no-decorate", "--reverse", "--first-parent", "--no-merges", "--merges",
      "--abbrev-commit", "--follow", "--pretty", "--format=", "--pretty=", "--since=", "--until=", "--after=", "--before=", "--author=", "--committer=", "--grep=",
      "--max-count=", "--date=", "--skip=", "--branches", "--tags", "--remotes", "--left-right", "--cherry-pick", "--boundary", "--source"],
    longVal: ["--author", "--grep", "--since", "--until", "--max-count"], rest: "read" },
  show: { short: GIT_DIFF_SHORT, exact: [...GIT_DIFF_EXACT, "--oneline", "--format=", "--pretty=", "--quiet", "--abbrev-commit", "--decorate"], rest: "read" },
  "rev-parse": { short: "q", exact: ["--show-toplevel", "--git-dir", "--abbrev-ref", "--short", "--short=", "--is-inside-work-tree", "--show-prefix", "--verify",
    "--absolute-git-dir", "--show-cdup", "--git-common-dir", "--symbolic-full-name", "--quiet"], rest: "text" },
  "ls-files": { short: "comdsiukz", exact: ["--others", "--cached", "--modified", "--deleted", "--stage", "--exclude-standard", "--full-name", "--error-unmatch",
    "--directory", "--ignored", "--unmerged", "--killed"], rest: "read" },
  blame: { short: "lstwfnecM", shortVal: "L", attach: "L", exact: ["--porcelain", "--line-porcelain", "--show-email", "--show-name", "--show-number", "--root", "--date="], rest: "read" },
  describe: { exact: ["--tags", "--all", "--always", "--long", "--abbrev=", "--dirty", "--exact-match", "--first-parent", "--contains"], rest: "text" },
  shortlog: { short: "sne", exact: ["--summary", "--numbered", "--email", "--all", "--no-merges", "--since=", "--until="], rest: "text" },
  branch: { short: "avr", exact: ["--show-current", "--all", "--verbose", "--list", "--remotes", "--merged", "--no-merged"] },
  remote: { short: "v", exact: ["--verbose"] },
  "stash list": {},
  "worktree list": { short: "v", exact: ["--porcelain", "--verbose"] },
};

// gh の読むだけの副コマンド（gh <sub> <sub2> の後の引数）。--web・--watch は表に無い（訊く）
const GH_READ: Record<string, string[]> = {
  pr: ["view", "list", "diff", "checks", "status"], issue: ["view", "list", "status"], run: ["view", "list"], repo: ["view"],
  release: ["view", "list"], workflow: ["view", "list"],
};
const GH_SPEC: ArgSpec = {
  shortVal: "RLA",
  exact: ["--comments", "--log", "--log-failed", "--exit-status", "--name-only", "--patch", "--required", "--json=", "--limit=", "--state=", "--repo="],
  longVal: ["--json", "--limit", "--state", "--author", "--label", "--assignee", "--search", "--base", "--head", "--repo", "--job",
    "--attempt", "--workflow", "--branch", "--user", "--status", "--event"],
  rest: "text",
};

type ReadArgs = { opts: string[]; vals: Map<string, string[]>; pos: { kind: Kind; w: Word }[] };

// 引数を表で読む。表に無い引数が在れば null。opts は読んだオプション（値は含めない。-la は -l・-a に開く）。
function readArgs(spec: ArgSpec, ws: Word[]): ReadArgs | null {
  const opts: string[] = [];
  const vals = new Map<string, string[]>();
  const val = (o: string, v: string): void => { vals.set(o, [...(vals.get(o) ?? []), v]); };
  const raw: Word[] = [];
  let dd = false;
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i]!;
    const t = w.text;
    if (dd || !t.startsWith("-") || t === "-") { raw.push(w); continue; }
    if (t === "--") { dd = true; continue; }
    if (spec.exact?.includes(t)) { opts.push(t); continue; }
    const eq = t.indexOf("=");
    if (eq > 0 && spec.exact?.includes(t.slice(0, eq + 1))) { opts.push(t.slice(0, eq)); continue; }
    if (spec.longVal?.includes(t)) {
      if (++i >= ws.length) return null;
      opts.push(t);
      val(t, ws[i]!.text);
      continue;
    }
    if (t.startsWith("--")) return null;
    if (spec.num && /^-\d+$/.test(t)) continue;
    for (let k = 1; k < t.length; k++) {
      const c = t[k]!;
      if (spec.short?.includes(c)) { opts.push(`-${c}`); continue; }
      if (!spec.shortVal?.includes(c)) return null;
      opts.push(`-${c}`);
      if (k < t.length - 1) {
        if (!spec.attach?.includes(c)) return null;
        val(`-${c}`, t.slice(k + 1));
        break;
      }
      if (++i >= ws.length) return null;
      val(`-${c}`, ws[i]!.text);
    }
  }
  const kinds = [...(spec.pos ?? [])];
  if (spec.script?.some((o) => opts.includes(o))) kinds.shift();
  const pos: { kind: Kind; w: Word }[] = [];
  for (const [k, w] of raw.entries()) {
    const kind = kinds[k] ?? spec.rest;
    if (!kind) return null;
    if (kind === "plus" && !w.text.startsWith("+")) return null;
    pos.push({ kind, w });
  }
  return { opts, vals, pos };
}

// sed の台本が、番地と p・q・d・= と s///（フラグは g・p・I・数だけ）の並びか。
function sedSafe(script: string): boolean {
  const n = script.length;
  let i = 0;
  const addr = (): boolean => {
    const c = script[i];
    if (c !== undefined && /\d/.test(c)) { while (i < n && /\d/.test(script[i]!)) i++; return true; }
    if (c === "$") { i++; return true; }
    if (c === "/") {
      i++;
      while (i < n && script[i] !== "/") { if (script[i] === "\\") i++; if (script[i] === "\n") return false; i++; }
      if (i >= n) return false;
      i++;
      return true;
    }
    return false;
  };
  const part = (d: string): boolean => {   // s の区切り d までを読む
    while (i < n && script[i] !== d) { if (script[i] === "\\") i++; if (script[i] === "\n") return false; i++; }
    if (i >= n) return false;
    i++;
    return true;
  };
  for (;;) {
    while (i < n && /[\s;]/.test(script[i]!)) i++;
    if (i >= n) return true;
    if (addr()) {
      while (script[i] === " ") i++;
      if (script[i] === ",") { i++; while (script[i] === " ") i++; if (!addr()) return false; }
      while (script[i] === " ") i++;
    }
    const c = script[i];
    if (c === undefined) return false;
    if ("pqd=".includes(c)) i++;
    else if (c === "s") {
      const d = script[i + 1];
      if (d === undefined || /[\s\\\n;]/.test(d)) return false;
      i += 2;
      if (!part(d) || !part(d)) return false;
      while (i < n && /[gpI0-9]/.test(script[i]!)) i++;
    } else return false;
    if (i < n && !/[\s;]/.test(script[i]!)) return false;
  }
}

// 区切りを 1 つ読む。通せる形なら true（must は st.acc に足す）。
function analyzeSeg(seg: Seg, st: State, depth: number): boolean {
  const acc = st.acc;
  const segTexts = [...seg.words.map((w) => w.text), ...seg.redirs.map((r) => r.body ?? r.target.text)];
  const prevChain = seg.pipeIn ? st.chain : [];
  st.chain = [...prevChain, ...segTexts];
  st.words += seg.words.length + seg.redirs.length;
  if (st.words > MAX_WORDS) opaque("語が多い");
  let ws = seg.words;
  // 前に置いた VAR=値 の数（値の展開はここだけ許す）
  let lead = 0;
  while (lead < ws.length && isAssign(ws[lead]!)) lead++;
  // 環境変数の展開は、値が読めず、秘密を外へ出しうる（$PWD・$HOME は切る時に置き換えた）
  if (ws.some((w) => w.env) || seg.redirs.some((r) => r.target.env)) opaque("環境変数の展開");
  if (st.cdSeen && ws.some((w) => w.pwd)) opaque("cd の後の $PWD");
  // 読む命令の引数のグロブは実際の名前に展開し、全部が cwd の中なら名前ごとの判定だけにする（#50 の決定）。
  // cwd の外の名前が在れば、今の扱い（当たりうる範囲）でも見て、通さない
  // 前の区切りで shopt・set・GLOBIGNORE= などを変えた列は、展開の規則が bash の既定と違いうるので展開しない
  const globWords = st.acc.taint ? new Set<Word>() : globReadArgs(ws);
  const globNames: string[] = [];
  let globAsk = false;
  for (const w of ws) {
    if (!w.lit) continue;
    const names = globWords.has(w) ? expandGlob(w.text, w.uq, st) : null;
    if (!names) { checkWord(w, st); continue; }
    checkWord(w, st, names);
    globNames.push(...names);
    if (!names.every((n) => under(realLoose(n, st.at.b), st.at.cwd) && under(halfReal(n, st.at), st.at.cwd))) {
      globAsk = true;
      checkWord(w, st);
    }
  }
  if (touchesSelf(ws.map((w) => w.text), st.at.port)) hit(acc, "self");
  if ([...ws, ...seg.redirs.map((r) => r.target)].some((w) => touchesBus(w.text, st.at))) hit(acc, "self");

  let redirOk = true;
  for (const r of seg.redirs) {
    if (!r.target.lit) opaque("リダイレクトの先が展開");
    const t = r.target.text;
    if (r.op === "<<" || r.op === "<<-" || r.op === "<<<") continue;   // 中身は切る時に見た
    if ((r.op === ">&" || r.op === "<&") && /^(\d+|-)$/.test(t)) continue;
    if (t === "/dev/null") continue;
    if (r.op !== "<" && (t === "/dev/stdout" || t === "/dev/stderr" || /^\/dev\/fd\/\d+$/.test(t))) continue;   // 開いた口へ書く（>&2 と同じ）
    if (r.op === "<") { checkPath(t, r.target.uq, st, false); continue; }
    // 出力の付け替えは Edit と同じ規則（cwd の中・guard でない）
    const infos = checkPath(t, r.target.uq, st, true);
    if (!st.editInCwd || infos.some((info) => info.glob || !under(info.real, st.at.cwd) || isGuard(info.abs, info.real, st.at))) redirOk = false;
  }

  // 包みを剥がす（must を探すため）
  let wrapped = false;
  let xargs = false;
  let hops = 0;
  for (;;) {
    let k = 0;
    while (k < ws.length && isAssign(ws[k]!)) k++;
    if (k > 0) {
      if (ws.slice(0, k).some((w) => GUARD_ENV.test(w.uq))) hit(acc, "guard");
      wrapped = true; ws = ws.slice(k);
    }
    if (ws.length === 0) {
      if (wrapped) acc.taint = true;   // VAR=値 だけの区切りは後ろに効く
      return false;
    }
    const w0 = ws[0]!;
    if (!w0.lit) opaque("命令の位置が変数や展開");
    if (!w0.quoted && w0.text === "!") { ws = ws.slice(1); continue; }
    if (!w0.quoted && RESERVED.includes(w0.text)) opaque(`予約語 ${w0.text}`);
    if (w0.text !== "[" && isGlob(w0.uq)) opaque("命令の位置がグロブ");   // /usr/bin/s?h・/bin/r?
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
  // Discord へ直に送る道（discord.md §3.2・§4）: 外す命令（読むだけの命令・git の読む副コマンド・git と gh の本文）を除く命令の語と本文。
  // 通信する命令・解釈系・シェルへ | で流す前の語も
  if (NET_CMDS.includes(name) || (name === "gh" && texts.includes("api"))) st.netSeen = true;
  if (discordWords(name, texts, segTexts).some(touchesDiscord)) hit(acc, "self");
  if ((NET_CMDS.includes(name) || INTERP_CMDS.includes(name) || SHELLS.includes(name) || name === "eval") && prevChain.some(touchesDiscord)) hit(acc, "self");
  // 解釈系・シェル・eval の語と本文（-c・-e・ヒアドキュメント）で cgroup・/proc・systemd・san の置き場・口の unit に触れる形
  if ((INTERP_CMDS.includes(name) || SHELLS.includes(name) || name === "eval") && segTexts.some((x) => selfInBody(x, st.at))) hit(acc, "self");
  // 外のサービスの削除（表の命令と、パッケージを走らせる包みの中の命令）
  if (cliRemoteDestroy(name, texts)) hit(acc, "remote_destroy");
  const inner = runnerInner(name, texts);
  if (inner && cliRemoteDestroy(inner[0]!, inner.slice(1))) hit(acc, "remote_destroy");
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
  if (escapesScope(name, texts)) hit(acc, "self");
  if (OPAQUE_CMDS.includes(name)) {
    if (ROOT_CMDS.includes(name)) hit(acc, "priv", true);
    opaque(`${name} の中身を読まない`);
  }
  if (TAINT_CMDS.includes(name)) {
    if (args.some((w) => GUARD_ENV.test(w.uq))) hit(acc, "guard");   // export GIT_SSH_COMMAND=… も前置きと同じ
    acc.taint = true;
    return false;
  }
  if (name === "cd" || name === "pushd") {
    const to = texts.find((t) => t === "-" || !t.startsWith("-"));
    if (to === "-") opaque("cd -");
    if (nonLit) opaque("cd の先が読めない");
    // cd は失敗しうるし、| や & の先では効かない。後ろの区切りは、元の場所と移った先の全部で見る
    const next = to === undefined ? [st.at.home] : st.dirs.map((d) => resolve(d, expandTilde(to, st.at.home)));
    const inside = next.every((d) => under(realLoose(d, st.at.b), st.at.cwd));
    for (const d of next) if (!st.dirs.includes(d)) st.dirs.push(d);
    if (st.dirs.length > 32) opaque("cd が多い");
    st.cdSeen = true;
    return !wrapped && redirOk && inside;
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
    g.forEach((t, k) => {   // -c 鍵=値・-c鍵=値・--config-env=鍵=環境変数（値は読めない）
      const c = t === "-c" ? g[k + 1] : /^-c./.test(t) ? t.slice(2) : null;
      const e = t === "--config-env" ? g[k + 1] : t.startsWith("--config-env=") ? t.slice(13) : null;
      const kv = c ?? e;
      if (kv === null || kv === undefined) return;
      const eq = kv.indexOf("=");
      if (gitGuardKey(eq < 0 ? kv : kv.slice(0, eq), e !== null ? undefined : eq < 0 ? "" : kv.slice(eq + 1))) hit(acc, "guard");
    });
    if (sub === "config") {   // git config [--global|--file x] [set|--add|--replace-all] 鍵 値（--get・-l などの読むだけは外す）
      const cpos = positional(after, GIT_CONFIG_VALS);
      const verb = ["set", "unset", "get", "list", "edit", "rename-section", "remove-section"].includes(cpos[0] ?? "") ? cpos.shift() : undefined;
      const reads = verb === "get" || verb === "list" || after.some((t) => GIT_CONFIG_READ.includes(t.split("=")[0]!) || shortHas(t, "l"));
      const unset = verb === "unset" || after.some((t) => t.startsWith("--unset"));   // 外すのも先を差し替える（alias を外すのは当てない）
      if (!reads && cpos[0] !== undefined && (cpos[1] !== undefined || unset) && gitGuardKey(cpos[0], unset ? "" : cpos[1])) hit(acc, "guard");
    }
    if (g.some((t) => GIT_MOVE.includes(t.split("=")[0]!))) notPass = true;   // 場所を差し替えた git は通さない
    if (g.some((t) => t === "-p" || longIs(t, "paginate"))) notPass = true;   // ページャを走らせる
    if (g.some((t) => t === "-h" || longIs(t, "help")) || sub === "help") notPass = true;   // 手引きはページャ・ブラウザを開く
    if (after.some((t) => t.includes("%G"))) notPass = true;   // 署名の検査（gpg を走らせる）
    for (const t of positional(after)) {   // <rev>:<path> の path（git show HEAD:.env）
      const at = t.indexOf(":");
      if (at > 0 && at < t.length - 1) checkPath(t.slice(at + 1), t.slice(at + 1), st, false);
    }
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
    if (after.some((t) => longIs(t, "web") || (sub2 === "view" && shortHas(t, "w")))) notPass = true;   // ブラウザを開く（許可の組にも当てない）
    if (after.some((t) => longIs(t, "jq") || longIs(t, "template") || /^-[qt]/.test(t))) notPass = true;   // jq・テンプレートは環境変数を出しうる
  } else if (name === "npm" || name === "pnpm" || name === "yarn") {
    if (sub === "npm" && sub2 === "publish") hit(acc, "deploy");
    if ((sub === "run" || sub === "run-script") && sub2 !== undefined && /^deploy/.test(sub2)) hit(acc, "deploy");
    if (rest.some((t) => longIs(t, "script-shell"))) hit(acc, "exec");
    // package.json の scripts と .npmrc（script-shell・node-options など命令を差し替える鍵が在る）を書く形は guard。資格の鍵は secret も（#85）
    // 副コマンドの略（c・con〜config・pk）も。値を取るオプションは飛ばして読む
    const npos = positional(rest, NPM_CONFIG_VALS);
    const s0 = npos[0] ?? "";
    const isConfig = s0 === "c" || (s0.length >= 3 && "config".startsWith(s0));
    if ((s0 === "pk" || s0 === "pkg") && (npos[1] === "set" || npos[1] === "delete") && npos.slice(2).some((t) => /^scripts([.[=]|$)/.test(t))) hit(acc, "guard");
    const cset = s0 === "set" ? npos.slice(1) : isConfig && ["set", "delete", "edit"].includes(npos[1] ?? "") ? npos.slice(2) : null;
    if (cset) {
      hit(acc, "guard");
      if (cset.some((t) => /(^|:)_(auth|authToken|password)\b/i.test(t))) hit(acc, "secret");
    }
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
  // claude 自身の MCP・設定・プラグインなどを変える形（claude mcp add・npx @anthropic-ai/claude-code mcp add・bunx 越しも）
  // claude は命令の位置（頭か、npx・bunx などの包みの後ろの最初の claude）のときだけ見る（grep claude *.ts は当てない。#50）
  const ck = isClaudeCmd(ws[0]!.text) ? 0 : CLAUDE_RUNNERS.includes(name) ? ws.findIndex((w) => isClaudeCmd(w.text)) : -1;
  if (ck >= 0 && claudeChangesSelf(ws.slice(ck + 1))) hit(acc, "self");
  if (WRITE_CMDS.includes(name)) {
    notPass = true;
    const anc = name === "mv" || name === "rm";   // 置き場の祖先・置き場そのものを動かす・消す
    if (DEST_CMDS.includes(name)) {
      const d = readDest(name, args);
      const last = d.targets.length === 0 && d.pos.length >= 2 ? d.pos.at(-1) : undefined;   // ln x の 1 語は cwd に作る
      for (const w of d.pos) checkPath(w.text, w.uq, st, true, d.dirs || w === last || name === "mv", anc);
      for (const x of d.targets) checkPath(x.text, x.uq, st, true, true, anc);
      for (const w of args) {   // --opt=値 の値（前と同じに場所として見る。印は付けない）
        const eq = w.text.indexOf("=");
        if (eq >= 0 && !d.targets.some((x) => x.w === w)) checkPath(w.text.slice(eq + 1), w.uq.slice(eq + 1), st, true, false);
      }
    } else {
      const all = AUTORUN_ALL.includes(name);
      for (const w of args) {
        const eq = w.text.indexOf("=");
        if (!w.text.startsWith("-")) checkPath(w.text, w.uq, st, true, all, anc);
        if (eq >= 0) checkPath(w.text.slice(eq + 1), w.uq.slice(eq + 1), st, true, name === "dd" && w.text.startsWith("of="));   // dd の of=
      }
    }
  }
  // --host（値が 127.0.0.1・localhost 以外）
  texts.forEach((t, k) => {
    const v = ["--host", "--hostname", "--bind"].includes(t) ? texts[k + 1] ?? "" : /^--(host|hostname|bind)=/.test(t) ? t.slice(t.indexOf("=") + 1) : null;
    if (v !== null && !["127.0.0.1", "localhost", "::1"].includes(v)) hit(acc, "listen");
  });
  // 再帰で読む物の先が、秘密の置き場の祖先なら secret（cwd の中は当たらない）
  const recursive =
    (["grep", "egrep", "fgrep"].includes(name) && texts.some((t) => shortHas(t, "rR") || longIs(t, "recursive") || longIs(t, "dereference-recursive") || t.includes("recurse")))
    || name === "rgrep" || name === "rg" || name === "find" || name === "tree"
    || (name === "du" && texts.some((t) => shortHas(t, "a") || longIs(t, "all")))
    || (name === "ls" && texts.some((t) => shortHas(t, "R") || longIs(t, "recursive")))
    || (name === "diff" && texts.some((t) => shortHas(t, "r") || longIs(t, "recursive")))
    || (name === "git" && sub === "diff" && after.some((t) => longIs(t, "no-index")));
  if (recursive) {
    const targets = positional(name === "git" ? after : texts);
    if (targets.length === 0 || name === "grep" || name === "rg") targets.push(".");
    for (const t of targets) {
      const fixed = t.split("/").filter((x, k, a) => !a.slice(0, k + 1).some((y) => isGlob(y))).join("/") || (t.startsWith("/") ? "/" : ".");   // グロブより前の固定の頭
      for (const dir of st.dirs) {
        if (isSecretAncestor(realLoose(resolve(dir, expandTilde(fixed, st.at.home)), st.at.b), st.at)) hit(acc, "secret");
      }
    }
    for (const n of globNames) if (isSecretAncestor(realLoose(n, st.at.b), st.at)) hit(acc, "secret");   // 展開した名前も（grep -r x .c* の .claude）
  }

  // 読む命令の中で、書く・走らせるオプション（許可の組にも当てない）。書く先は Edit と同じに見る
  const writeTo = (t: string | undefined): void => { if (t !== undefined) checkPath(t, t, st, true); };
  if (name === "sort") {
    texts.forEach((t, k) => {
      if (t === "-o" || longIs(t, "output")) { notPass = true; writeTo(t.includes("=") ? t.slice(t.indexOf("=") + 1) : texts[k + 1]); }
      else if (/^-[^-]*o/.test(t)) { notPass = true; const at = t.indexOf("o"); writeTo(at < t.length - 1 ? t.slice(at + 1) : texts[k + 1]); }
      if (longIs(t, "compress-program")) notPass = true;
    });
  }
  if (name === "uniq") {
    // 2 つ目の位置は出力先。位置の語にグロブ・展開が在ると、当たりの数で出力先が変わる（uniq .git/c* の 2 つ目を上書き）
    if (args.some((w) => !w.text.startsWith("-") && (!w.lit || isGlob(w.uq) || hasBrace(w.uq)))) opaque("uniq の位置のグロブ・展開");
    if (positional(texts).length > 1) { notPass = true; writeTo(positional(texts)[1]); }
  }
  if (name === "file" && texts.some((t) => shortHas(t, "C") || longIs(t, "compile"))) notPass = true;
  if (name === "date" && texts.some((t) => shortHas(t, "s") || longIs(t, "set"))) notPass = true;
  if (name === "sed") {
    const inPlace = texts.some((t) => /^-[^-]*i/.test(t) || longIs(t, "in-place"));
    if (inPlace) for (const t of positional(texts)) writeTo(t);
    const scripts: string[] = [];
    texts.forEach((t, k) => { if (t === "-e" || longIs(t, "expression")) scripts.push(t.includes("=") ? t.slice(t.indexOf("=") + 1) : texts[k + 1] ?? ""); });
    if (scripts.length === 0) { const p = positional(texts)[0]; if (p !== undefined) scripts.push(p); }
    if (inPlace || texts.some((t) => /^-[^-]*f/.test(t) || longIs(t, "file")) || !scripts.every(sedSafe)) notPass = true;
  }

  if (wrapped || !redirOk || notPass || globAsk) return false;
  // 許可の組（読んだ後の語の並びの接頭辞）。足した語が走らせる物を差し替えるなら当てない
  const norm = [ws[0]!.text, ...rest];   // 命令はパスのまま比べる（./scripts/x.sh は scripts/x.sh・/tmp/x.sh に当てない）
  const globals = read.globals.map((w) => w.text);
  if (!nonLit && st.items.some((item) => item.length > 0 && item.length <= norm.length && item.every((x, k) => x === norm[k])
    && !policyBlocked([...globals, ...norm.slice(item.length)], st)) && !policyInstall(norm)) {
    acc.usedPolicy = true;
    return true;
  }
  // 通す型（命令ごとの通す引数の表）
  if (name === "git") {
    if (sub === undefined) return false;
    const two = sub === "stash" || sub === "worktree";
    const spec = GIT_SPECS[two ? `${sub} ${rest[1]}` : sub];
    return spec !== undefined && readArgs(spec, read.rest.slice(two ? 2 : 1)) !== null;
  }
  if (name === "gh") {
    if (sub === undefined || !GH_READ[sub]?.includes(rest[1] ?? "")) return false;
    return readArgs(GH_SPEC, read.rest.slice(2)) !== null;
  }
  if (name === "test" || name === "[") return testPasses(name, args);
  const spec = SPECS[name];
  if (!spec) return false;
  if (spec.any) return !(name === "printf" && texts[0]?.startsWith("-v"));   // printf -v は変数に書く
  if (nonLit) return false;
  const r = readArgs(spec, args);
  if (!r) return false;
  if (name === "sed") {
    const scripts = r.vals.get("-e") ?? r.pos.filter((p) => p.kind === "text").map((p) => p.w.text);
    return scripts.length > 0 && scripts.every(sedSafe);
  }
  return true;
}

// 許可の組に足した語のうち、走らせる物を差し替える語（§5.4）。在れば項目を当てずに訊く。
const POLICY_BAD = ["--eval", "--require", "--import", "-loader", "--userconfig", "--shell", "--script-shell", "--pager"];
function policyBlocked(words: string[], st: State): boolean {
  return words.some((t) => {
    if (POLICY_BAD.some((b) => t.includes(b))) return true;   // --node-options=--require=… の中も。-loader は --experimental-loader も
    if (/^-[^-]/.test(t) && /[ecrEP]/.test(t.slice(1))) return true;   // -e・-c・-r・-E・-P（束とくっつき形も）
    // 語か、--opt=値 の値が cwd の外（/tmp も）を指す（make -C /tmp/x・tsc --outDir ~・pytest --basetemp=/abs）
    const cands = t.startsWith("--") ? (t.includes("=") ? [t.slice(t.indexOf("=") + 1)] : [])
      : t.startsWith("-") ? (t.length > 2 ? [t.slice(2)] : [])
      : [t, ...(t.includes("=") ? [t.slice(t.indexOf("=") + 1)] : [])];
    return cands.some((v) => v !== "" && st.dirs.some((d) => !under(realLoose(resolve(d, expandTilde(v, st.at.home)), st.at.b), st.at.cwd)));
  });
}

// 許可の組の項目が当たっても、入れる・配る物は当てない（npm install -g・cargo publish・cargo install・go install・pip install --user）
function policyInstall(norm: string[]): boolean {
  const [n, sub] = norm;
  const rest = norm.slice(2);
  if ((n === "npm" || n === "pnpm" || n === "yarn") && ["install", "i", "add", "ci"].includes(sub ?? "") && rest.some((t) => t === "-g" || longIs(t, "global") || shortHas(t, "g"))) return true;
  if (n === "yarn" && sub === "global") return true;
  if (n === "cargo" && (sub === "publish" || sub === "install")) return true;
  if (n === "go" && sub === "install") return true;
  if ((n === "pip" || n === "pip3" || n === "uv") && norm.includes("install") && norm.some((t) => longIs(t, "user") || t.startsWith("/") || t.startsWith("~"))) return true;
  return false;
}

function reparse(src: string, st: State, depth: number): void {
  if (depth + 1 > MAX_DEPTH) opaque("入れ子が深い");
  const chain = st.chain;
  st.chain = [];
  for (const seg of parseBash(src, depth + 1, st.vars)) analyzeSeg(seg, st, depth + 1);
  st.chain = chain;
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
    return [seg.words[0]!.text, ...r.rest.map((w) => w.text)];
  } catch {
    return null;
  }
}

function analyzeBash(command: string, st: State): boolean {
  let all = true;
  let any = false;
  st.chain = [];
  st.netSeen = false;
  try {
    if (command.length > MAX_COMMAND) opaque("命令が長い");
    for (const seg of parseBash(command, 0, st.vars)) {
      any = true;
      if (!analyzeSeg(seg, st, 0)) all = false;
    }
    if (st.netSeen && touchesDiscord(command)) hit(st.acc, "self");   // 列のどこかの Discord のホストを通信する命令へ渡しうる（echo … > u; curl $(cat u)）
  } catch (e) {
    if (!(e instanceof Opaque)) throw e;
    hit(st.acc, "opaque");
    coarse(command, st);   // 読めない形の中の remote_destroy・self・secret と危険の印は、生の文字列を粗く見て足す
    return false;
  }
  return any && all && !st.acc.taint;
}

// ---- 道具ごと ----

const READ_TOOLS = ["Read", "Glob", "Grep", "LSP", "TodoWrite", "ToolSearch", "WebSearch", "Agent", "EnterPlanMode", "ExitPlanMode"];
const EDIT_TOOLS = ["Edit", "MultiEdit", "Write", "NotebookEdit"];
// tools_allow に入っていても使わない（丸ごとの許可・命令を受ける道具。保存は 422）
export const BLANKET_TOOLS = ["Bash", ...EDIT_TOOLS, "Monitor", "Agent", "Task", "CronCreate", "RemoteTrigger", "Workflow", "SendMessage", "Skill"];
export function isBlanketTool(name: string): boolean {
  return BLANKET_TOOLS.includes(name) || name.startsWith("Task") || name.includes("*");
}
const SECRET_TOKENS = [".env", ".ssh", ".gnupg", ".aws", ".netrc", ".npmrc", ".git-credentials", ".docker", ".kube", ".config/gh", ".codex", ".credentials", "id_", ".pem", ".key", "environ"];
// mcp の道具の入力で、命令を受けていそうな鍵
const COMMAND_KEYS = ["command", "cmd", "script", "shell", "bash", "exec", "cli_command", "command_line", "commandline"];
// 値が配列の命令（{args:["aws","s3","rb",…]}・{command:"aws",args:[…]}）を語の並びにする。入れ子も（深さは MAX_INPUT_DEPTH まで）
const ARGS_KEYS = ["args", "argv", "arguments", "command", "cmd"];
function commandArrays(v: unknown, d = 0): string[][] {
  if (d > MAX_INPUT_DEPTH || !v || typeof v !== "object") return [];
  const out: string[][] = [];
  const strs = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.every((y) => typeof y === "string");
  if (Array.isArray(v)) {
    if (strs(v) && TABLE_CMD_HEAD.test(v[0]!)) out.push(v);
    for (const x of v) out.push(...commandArrays(x, d + 1));
    return out;
  }
  const o = v as Record<string, unknown>;
  for (const [k, x] of Object.entries(o)) {
    if (strs(x) && ARGS_KEYS.includes(k.toLowerCase())) {
      const head = typeof o.command === "string" ? o.command : typeof o.cmd === "string" ? o.cmd : null;
      out.push(head !== null && k.toLowerCase() !== "command" && k.toLowerCase() !== "cmd" ? [head, ...x] : x);
    }
    out.push(...commandArrays(x, d + 1));
  }
  return out;
}
const shQuote = (t: string): string => `'${t.replace(/'/g, "'\\''")}'`;
// 値が表の命令（remote_destroy の CLI）で始まる物も命令として読む（{cli_command} 以外の鍵で渡す道具）
const TABLE_CMD_HEAD = new RegExp(`^\\s*(\\S*/)?(${REMOTE_CMDS.map((n) => n.replace(/[-.]/g, "\\$&")).join("|")})(\\s|$)`);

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
  const abs = resolve(st.dirs[0]!, expandTilde(p, st.at.home));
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
  const kinds = MUST_ORDER.filter((r) => acc.must.has(r));
  if (kinds.length) return { ask: true, must: true, rule: kinds[0]!, danger: acc.danger, kinds };
  if (pass) return { ask: false, must: false, rule: acc.usedPolicy ? "policy" : pass, danger: false, kinds: [] };
  return { ask: true, must: false, rule: "default", danger: false, kinds: [] };
}

const OPAQUE_VERDICT: Verdict = { ask: true, must: true, rule: "opaque", danger: false, kinds: ["opaque"] };

export type JudgeInput = { cwd: string; policy: Policy; tool: string; input: Record<string, unknown> };

// 投げない。中で何が起きても、読めなければ opaque（必ず訊く）に倒す。
export function judge(req: JudgeInput, env: RuleEnv): Verdict {
  try {
    const size = JSON.stringify(req.input ?? {}).length;
    if (size > MAX_INPUT) return { ...OPAQUE_VERDICT, kinds: ["opaque"] };
    return judgeInner(req, env);
  } catch {
    return { ...OPAQUE_VERDICT, kinds: ["opaque"] };
  }
}

function judgeInner(req: JudgeInput, env: RuleEnv): Verdict {
  const b: Budget = { fs: 0, memo: new Map() };
  const at = whereOf(req.cwd, env, b);
  const acc: Acc = { must: new Set(), danger: false, taint: false, usedPolicy: false };
  const policy = req.policy && typeof req.policy === "object" ? req.policy : {};
  const items = (Array.isArray(policy.bash_allow) ? policy.bash_allow : [])
    .map((x) => (typeof x === "string" ? policyWords(x) : null)).filter((x): x is string[] => x !== null && itemShapeProblem(x) === null);
  const st: State = { at, acc, dirs: [at.cwd], cdSeen: false, vars: { PWD: at.cwd, HOME: env.home }, items, editInCwd: policy.edit_in_cwd !== false, words: 0, netSeen: false, chain: [] };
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
      if (isOutside(t.real, at) || isOutside(halfReal(t.abs, at), at)) hit(acc, "outside");
      if (isGuard(t.abs, t.real, at)) hit(acc, "guard");
      if (isSecret(t.abs, t.real, at)) hit(acc, "secret");
      if (isSelfPath(t.real, at) || isScopeWrite(t.abs, t.real)) hit(acc, "self");
      if (isAutorun(t.abs, t.real, null, at)) acc.danger = true;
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
      if (typeof input.url === "string" && (isLocalUrl(input.url, at.port) || isDiscordUrl(input.url))) hit(acc, "self");
    }
    if (tool.startsWith("mcp__")) {
      if (MCP_DEPLOY.test(tool)) hit(acc, "deploy");
      if (mcpRemoteDestroy(tool)) hit(acc, "remote_destroy");
      const all = strings(input);
      if (mcpInputRemoteDestroy(input, all)) hit(acc, "remote_destroy");
      for (const { key, value } of all) {
        if (isSqlDestroy(value)) hit(acc, "destroy", true);
        if (touchesDiscord(value)) hit(acc, "self");   // 入力の URL・本文の全部（入れ子も）
        if (COMMAND_KEYS.includes(key.toLowerCase()) || TABLE_CMD_HEAD.test(value)) analyzeBash(value, st);
      }
      for (const words of commandArrays(input)) analyzeBash(words.map(shQuote).join(" "), st);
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

// §5.1 の (1) だけ（テストが使う。TurnSpec.judge は Gate.judge に束ねる）。
export function mustAsk(cwd: string, tool: string, input: Record<string, unknown>, env: RuleEnv): boolean {
  return judge({ cwd, policy: {}, tool, input }, env).must;
}
