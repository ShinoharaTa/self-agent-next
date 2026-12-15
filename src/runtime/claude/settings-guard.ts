// 設定ファイルの env を子に届かせない守り（docs/design/m1-core.md §5.5 の 6。issue #38）。
// settingSources を絞らない（D9）ので、user・project・local の settings.json の env は子の claude に入る【確: m0-results.md「#38」】。
// ターンを起こす前に 4 つのファイルを読み、在った名前を flag 層の settings.env で「アダプタが子に渡す値」に戻す（flag 層が勝つ【確】）。
// - 認証と行き先の名前（ROUTE_NAMES）はファイルに無くても常に戻す
// - user の設定の env の名前で、設定 claude.env_allow に在る物は戻さない（プロジェクト側にも在れば user の値を明示して入れる）
// - プロジェクト側のファイルに helper の鍵が在る・JSON として読めない → 子を起こさない（文にはファイルの場所と鍵の名前だけ）
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// 認証と行き先を差し替える名前。常に戻す。claude.env_allow に入れられない（config.ts が断る）。
export const ROUTE_NAMES: readonly string[] = [
  "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_OAUTH_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED",
  "PATH", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH",
];

// プロジェクト側のファイルに在れば子を起こさない鍵（命令を走らせて認証や送り先の値を作る物）。user の設定の物は断らない。
export const HELPER_KEYS: readonly string[] = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"];

export type SettingsFiles = { user: string; project: string[] };

// 読む 4 つ（cwd と git の根が同じなら 3 つ）。user は ${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json。
export function settingsFiles(cwd: string, parentEnv: Record<string, string | undefined>, home: string = homedir()): SettingsFiles {
  const project = [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")];
  for (let d = cwd; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) {
      if (d !== cwd) project.push(join(d, ".claude", "settings.local.json"));
      break;
    }
    if (dirname(d) === d) break;
  }
  return { user: join(parentEnv.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json"), project };
}

type Read = { found: false } | { found: true; obj: Record<string, unknown> } | { found: true; obj: null };

function readSettings(path: string): Read {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { found: false };
    return { found: true, obj: null };
  }
  try {
    const v: unknown = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { found: true, obj: null };
    const env = (v as Record<string, unknown>).env;
    if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env))) return { found: true, obj: null };
    return { found: true, obj: v as Record<string, unknown> };
  } catch {
    return { found: true, obj: null };
  }
}

const envOf = (obj: Record<string, unknown>): Record<string, unknown> => (obj.env ?? {}) as Record<string, unknown>;

export type GuardResult = { ok: true; env: Record<string, string> } | { ok: false; message: string };

// childEnv はアダプタが子に渡す環境（env.ts の childEnv の結果）。返す env を SDK の settings.env に入れる。
export function guardSettingsEnv(files: SettingsFiles, childEnv: Record<string, string>, envAllow: readonly string[]): GuardResult {
  const projectNames = new Set<string>();
  for (const path of files.project) {
    const r = readSettings(path);
    if (!r.found) continue;
    if (r.obj === null) return { ok: false, message: `プロジェクトの設定ファイル ${path} を JSON として読めないので、子を起こさない` };
    const helpers = HELPER_KEYS.filter((k) => Object.hasOwn(r.obj!, k));
    if (helpers.length) return { ok: false, message: `プロジェクトの設定ファイル ${path} に ${helpers.join("・")} が在るので、子を起こさない` };
    for (const k of Object.keys(envOf(r.obj))) projectNames.add(k);
  }
  const user = readSettings(files.user);
  if (user.found && user.obj === null) return { ok: false, message: `user の設定ファイル ${files.user} を JSON として読めないので、子を起こさない` };
  const userEnv = user.found && user.obj ? envOf(user.obj) : {};

  const allow = new Set(envAllow.filter((n) => !ROUTE_NAMES.includes(n)));
  const back = (name: string) => childEnv[name] ?? "";
  const env: Record<string, string> = {};
  for (const name of Object.keys(userEnv)) {
    if (!allow.has(name)) env[name] = back(name);
    else if (projectNames.has(name)) env[name] = String(userEnv[name]);   // プロジェクトが上書きできないように user の値を明示する
  }
  for (const name of projectNames) if (!(allow.has(name) && Object.hasOwn(userEnv, name))) env[name] = back(name);
  for (const name of ROUTE_NAMES) env[name] = back(name);
  return { ok: true, env };
}
