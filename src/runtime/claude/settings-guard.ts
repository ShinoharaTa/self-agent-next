// 設定ファイルの env を子に届かせない守り（docs/design/m1-core.md §5.5 の 6。issue #38）。
// settingSources を絞らない（D9）ので、user・project・local の settings.json の env は子の claude に入る【確: m0-results.md「#38」】。
// ターンを起こす前にファイルを読み、在った名前を flag 層の settings.env で「アダプタが子に渡す値」に戻す（flag 層が勝つ【確】）。
// - 認証と行き先の名前（ROUTE_NAMES）はファイルに無くても常に戻す
// - 子の置き場の名前（PLACE_NAMES）は、子の環境に在ればその値に戻し、無ければ空で戻さずファイルに在れば断る
// - user の設定の env の名前で、設定 claude.env_allow に在る物は戻さない（プロジェクト側にも在れば user の値を明示して入れる）
// - プロジェクト側のファイルに HELPER_KEYS の鍵が在る・読めない → 子を起こさない（文にはファイルの場所と鍵の名前だけ）
// - プロジェクト側の enabledPlugins は、出てくる名前と user の名前の全部を flag 層の settings.enabledPlugins で user の値（無ければ false）に戻す（issue #50 の決定 4）
// - プロジェクト側のファイルに PLUGIN_SOURCE_KEYS の鍵が在る → 子を起こさない（plugin の取得元・設定を変える）
// - オートモードの時（issue #85）: user・プロジェクト側の autoMode.allow に規則が在る → 子を起こさない（層の配列は足し合わされ、flag 層で落とせない）。
//   知らせるだけの物: autoMode.soft_deny（flag 層は常に "$defaults" を足す）・shell 以外の permissions.allow（数と道具の名前）・
//   permissions.additionalDirectories（数だけ）・プロジェクト側の autoMode.environment（数だけ。信頼先を広げうる）
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// 認証と行き先・子の起動に効く名前。子の環境の値（無ければ ""）に常に戻す。""で戻してもサブスクのまま通る【確】。
export const ROUTE_NAMES: readonly string[] = [
  "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_OAUTH_TOKEN",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV",
];

// 子の置き場を決める名前。"" で戻すと壊れるので、子の環境に無ければ戻さず、設定ファイルに在れば断る。
export const PLACE_NAMES: readonly string[] = ["PATH", "HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"];

// claude.env_allow に入れられない名前（config.ts が大文字小文字を無視して比べる）
export const LOCKED_NAMES: readonly string[] = [...ROUTE_NAMES, ...PLACE_NAMES];

// プロジェクト側のファイルに在れば子を起こさない鍵（命令を走らせる・認証や行き先を変える物。SDK の Settings 型から）。user の設定の物は断らない。
export const HELPER_KEYS: readonly string[] = [
  "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper",
  "customHeadersHelper", "proxyAuthHelper", "gcpAuthRefresh", "processWrapper", "policyHelper",
  "fileSuggestion", "statusLine", "subagentStatusLine", "sshHostCommands",
  "forceLoginMethod", "forceLoginGatewayUrl", "gatewayInternalNetworks",
];

// プロジェクト側のファイルに在れば子を起こさない鍵（plugin の取得元・設定を変える物。SDK の Settings 型から。issue #50 の決定 4）。
// additionalMarketplaces は extraKnownMarketplaces の別名、pluginConfigs は plugin の MCP サーバーの設定・選択肢、
// syncClaudeAiPlugins は local で同期した plugin をその workspace で隠す。
// strictKnownMarketplaces・blockedMarketplaces・prependPlugins などは managed の設定でしか効かない（型の説明）ので見ない。
export const PLUGIN_SOURCE_KEYS: readonly string[] = ["extraKnownMarketplaces", "additionalMarketplaces", "pluginConfigs", "syncClaudeAiPlugins"];

const MAX_BYTES = 1024 * 1024;
const AUTO_TOOLS_MAX = 10;   // 知らせに載せる道具の名前の数の上限
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;   // 知らせに載せてよい道具の名前の形（合わない規則は other に数える）
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);   // classifyAllShell で分類器に回る（知らせに数えない）

// オートモードの知らせ（issue #85。数と道具の名前だけ。規則の文・パス・値は載せない）。other は名前の形に合わない規則の数
export type AutoNotice = { reason: "auto-soft-deny" | "permissions-allow" | "additional-directories" | "auto-environment"; count: number; tools: string[]; other: number };

export type SettingsFiles = { user: string; project: string[]; refuse?: string };

// .git がファイル（worktree）のとき、その中の gitdir: から本体の根を解く。commondir が無ければ（submodule など）worktree の根だけ。
function mainRootOf(gitFile: string): string | null {
  const text = readSmall(gitFile);
  if (text === null || text === "absent") return null;
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return null;
  const gitdir = resolve(dirname(gitFile), m[1]!);
  const common = readSmall(join(gitdir, "commondir"));
  if (common === null) return null;
  if (common === "absent") return dirname(gitFile);
  return dirname(resolve(gitdir, common.trim()));
}

// 読む物: user・<cwd>/.claude の 2 つ・git の根の settings.local.json（worktree なら本体の根の物も）。cwd は実体に直してから辿る。
export function settingsFiles(cwd: string, parentEnv: Record<string, string | undefined>, home: string = homedir()): SettingsFiles {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {}
  const project = [join(real, ".claude", "settings.json"), join(real, ".claude", "settings.local.json")];
  const user = join(parentEnv.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
  const add = (root: string) => {
    const f = join(root, ".claude", "settings.local.json");
    if (!project.includes(f)) project.push(f);
  };
  for (let d = real; ; d = dirname(d)) {
    const git = join(d, ".git");
    let st;
    try {
      st = statSync(git);
    } catch {
      st = null;
    }
    if (st) {
      add(d);
      if (!st.isDirectory()) {
        const main = mainRootOf(git);
        if (main === null) return { user, project, refuse: `git の ${git} を読めないので、子を起こさない` };
        add(main);
      }
      break;
    }
    if (dirname(d) === d) break;
  }
  return { user, project };
}

// 通常ファイル（symlink は実体）で max（既定 1MiB）以下の物だけ読む。無い → "absent"、読めない・FIFO・フォルダ・大きすぎる → null。
// O_NONBLOCK で開いてから fstat で確かめる（FIFO で固まらない・確かめた物と読む物が同じ）。
export function readSmall(path: string, max: number = MAX_BYTES): string | null | "absent" {
  const r = readSmallWhy(path, max);
  return typeof r === "string" ? r : r.text ?? null;
}

export type ReadWhy = "absent" | { text: string; why?: undefined } | { text?: undefined; why: "too-big" | "not-file" | "unreadable" };

// readSmall と同じ読み方で、読めなかった理由も返す。
export function readSmallWhy(path: string, max: number = MAX_BYTES): ReadWhy {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : { why: "unreadable" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { why: "not-file" };
    if (st.size > max) return { why: "too-big" };
    return { text: readFileSync(fd, "utf8") };
  } catch {
    return { why: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

type Read = { found: false } | { found: true; obj: Record<string, unknown> } | { found: true; obj: null };

function readSettings(path: string): Read {
  const text = readSmall(path);
  if (text === "absent") return { found: false };
  if (text === null) return { found: true, obj: null };
  try {
    const v: unknown = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { found: true, obj: null };
    const env = (v as Record<string, unknown>).env;
    if (env !== undefined && !isObject(env)) return { found: true, obj: null };
    return { found: true, obj: v as Record<string, unknown> };
  } catch {
    return { found: true, obj: null };
  }
}

const envOf = (obj: Record<string, unknown>): Record<string, unknown> => (obj.env ?? {}) as Record<string, unknown>;

// enabledPlugins は、プロジェクト側のファイルに enabledPlugins が在る時だけ在る（user の名前とプロジェクトの名前の全部 → user の値か false）。
// auto はオートモードの時だけ在る。
export type GuardResult =
  | { ok: true; env: Record<string, string>; enabledPlugins?: Record<string, unknown>; auto?: { notices: AutoNotice[] } }
  | { ok: false; message: string };

// オートモードの層の見張り（issue #85）。settings の層の配列は足し合わされる【確: m0-results.md「#85」】ので、
// 分類器を緩める autoMode.allow は flag 層で落とせない → 断る。ほかは知らせるだけ（soft_deny の既定は flag 層が常に残す。adapter.ts）
type Layer = { path: string; obj: Record<string, unknown>; user: boolean };
const FIX_ALLOW = "その規則を外すか、設定 claude.permission_mode を cards にする";
function guardAutoMode(layers: Layer[]): { ok: true; notices: AutoNotice[] } | { ok: false; message: string } {
  let softFound = false;
  let softDeny = 0;
  let envCount = 0;
  let allowCount = 0;
  let allowOther = 0;
  let dirs = 0;
  const tools = new Set<string>();
  for (const { path, obj, user } of layers) {
    if (Object.hasOwn(obj, "autoMode")) {
      const am = obj.autoMode;
      if (!isObject(am)) return { ok: false, message: `設定ファイル ${path} の autoMode がオブジェクトでないので、子を起こさない` };
      for (const k of ["allow", "soft_deny", "environment"] as const) {
        if (Object.hasOwn(am, k) && !Array.isArray(am[k])) return { ok: false, message: `設定ファイル ${path} の autoMode.${k} が配列でないので、子を起こさない` };
      }
      const allow = (am.allow ?? []) as unknown[];
      if (allow.some((r) => r !== "$defaults")) return { ok: false, message: `設定ファイル ${path} の autoMode.allow に規則が在る（オートモードの分類器を緩め、san から落とせない）ので、子を起こさない（直し方: ${FIX_ALLOW}）` };
      if (Object.hasOwn(am, "soft_deny")) {
        softFound = true;
        softDeny += (am.soft_deny as unknown[]).filter((r) => r !== "$defaults").length;
      }
      if (!user) envCount += ((am.environment ?? []) as unknown[]).filter((r) => r !== "$defaults").length;
    }
    const perms = obj.permissions;
    if (!isObject(perms)) continue;
    if (Array.isArray(perms.allow)) {
      for (const r of perms.allow) {
        const name = String(r).split("(")[0]!.trim();
        if (SHELL_TOOLS.has(name)) continue;
        allowCount++;
        if (!TOOL_NAME.test(name)) allowOther++;
        else if (tools.size < AUTO_TOOLS_MAX) tools.add(name);
      }
    }
    if (Array.isArray(perms.additionalDirectories)) dirs += perms.additionalDirectories.length;
  }
  const notices: AutoNotice[] = [];
  if (softFound) notices.push({ reason: "auto-soft-deny", count: softDeny, tools: [], other: 0 });
  if (allowCount > 0) notices.push({ reason: "permissions-allow", count: allowCount, tools: [...tools], other: allowOther });
  if (dirs > 0) notices.push({ reason: "additional-directories", count: dirs, tools: [], other: 0 });
  if (envCount > 0) notices.push({ reason: "auto-environment", count: envCount, tools: [], other: 0 });
  return { ok: true, notices };
}

// childEnv はアダプタが子に渡す環境（env.ts の childEnv の結果）。返す env を SDK の settings.env に、enabledPlugins を settings.enabledPlugins に入れる。
// auto はオートモードで起こす時（autoMode・permissions.allow の層を見る。issue #85）
export function guardSettingsEnv(files: SettingsFiles, childEnv: Record<string, string>, envAllow: readonly string[], auto: boolean = false): GuardResult {
  if (files.refuse) return { ok: false, message: files.refuse };
  const layers: Layer[] = [];
  const projectNames = new Set<string>();
  const projectPlugins = new Set<string>();
  let pluginsFound = false;
  const where = new Map<string, string>();   // 名前 → 最初に在ったファイル（PLACE_NAMES を断る文に使う）
  for (const path of files.project) {
    const r = readSettings(path);
    if (!r.found) continue;
    if (r.obj === null) return { ok: false, message: `プロジェクトの設定ファイル ${path} を読めない（JSON でない・通常のファイルでない・1MiB を超える）ので、子を起こさない` };
    const helpers = HELPER_KEYS.filter((k) => Object.hasOwn(r.obj!, k));
    if (helpers.length) return { ok: false, message: `プロジェクトの設定ファイル ${path} に ${helpers.join("・")} が在るので、子を起こさない` };
    const sources = PLUGIN_SOURCE_KEYS.filter((k) => Object.hasOwn(r.obj!, k));
    if (sources.length) return { ok: false, message: `プロジェクトの設定ファイル ${path} に ${sources.join("・")} が在るので、子を起こさない` };
    layers.push({ path, obj: r.obj, user: false });
    if (Object.hasOwn(r.obj, "enabledPlugins")) {
      const plugins = r.obj.enabledPlugins;
      if (!isObject(plugins)) return { ok: false, message: `プロジェクトの設定ファイル ${path} の enabledPlugins がオブジェクトでないので、子を起こさない` };
      pluginsFound = true;
      for (const k of Object.keys(plugins)) projectPlugins.add(k);
    }
    for (const k of Object.keys(envOf(r.obj))) {
      projectNames.add(k);
      if (!where.has(k)) where.set(k, path);
    }
  }
  const user = readSettings(files.user);
  if (user.found && user.obj === null) return { ok: false, message: `user の設定ファイル ${files.user} を読めない（JSON でない・通常のファイルでない・1MiB を超える）ので、子を起こさない` };
  const userEnv = user.found && user.obj ? envOf(user.obj) : {};
  if (user.found && user.obj) layers.unshift({ path: files.user, obj: user.obj, user: true });
  let autoOut: { notices: AutoNotice[] } | undefined;
  if (auto) {
    const g = guardAutoMode(layers);
    if (!g.ok) return g;
    autoOut = { notices: g.notices };
  }
  const extra = autoOut ? { auto: autoOut } : {};
  for (const k of Object.keys(userEnv)) if (!where.has(k)) where.set(k, files.user);

  // 子の環境に無い置き場の名前がファイルに在れば断る（"" で戻すと子の置き場が壊れる）
  for (const name of PLACE_NAMES) {
    const file = where.get(name);
    if (file && !Object.hasOwn(childEnv, name)) return { ok: false, message: `設定ファイル ${file} の env に ${name} が在り、戻す値が無いので、子を起こさない` };
  }

  const locked = new Set(LOCKED_NAMES.map((n) => n.toUpperCase()));
  const allow = new Set(envAllow.filter((n) => !locked.has(n.toUpperCase())));
  const back = (name: string) => (Object.hasOwn(childEnv, name) ? childEnv[name]! : "");
  const env: Record<string, string> = Object.create(null);   // __proto__ などの名前も普通の鍵として持つ
  for (const name of Object.keys(userEnv)) {
    if (!allow.has(name)) env[name] = back(name);
    else if (projectNames.has(name)) env[name] = String(userEnv[name]);   // プロジェクトが上書きできないように user の値を明示する
  }
  for (const name of projectNames) if (!(allow.has(name) && Object.hasOwn(userEnv, name))) env[name] = back(name);
  for (const name of ROUTE_NAMES) env[name] = back(name);
  for (const name of PLACE_NAMES) if (Object.hasOwn(childEnv, name)) env[name] = childEnv[name]!;
  if (!pluginsFound) return { ok: true, env, ...extra };

  // flag 層の enabledPlugins はプロジェクトの値に勝つ【確: m0-results.md「#50 の 4」】。名前ごとに重なるか全部を置き換えるかは型に書かれていないので、
  // 置き換わる場合にも user の plugin が消えないように、user の名前も user の値で明示して入れる。
  // 順はプロジェクトの名前 → user の名前（CLI が名前を正規化して重なった時に、user の値が後に来て勝つように）
  const userPlugins = user.found && user.obj && isObject(user.obj.enabledPlugins) ? user.obj.enabledPlugins : {};
  const enabledPlugins: Record<string, unknown> = Object.create(null);
  for (const name of projectPlugins) if (!Object.hasOwn(userPlugins, name)) enabledPlugins[name] = false;
  for (const name of Object.keys(userPlugins)) enabledPlugins[name] = userPlugins[name];
  return { ok: true, env, enabledPlugins, ...extra };
}
