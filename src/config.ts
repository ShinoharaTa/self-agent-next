// 設定（docs/design/m1-core.md §8）。項目はここで全部を一度に決め、後の issue は足さない。知らない鍵はエラー。
// エラーの文には鍵の名前だけを出し、値（webhook_url など）を出さない。
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { refuseUnderClaudeDir } from "./paths.ts";
import { LOCKED_NAMES } from "./runtime/claude/settings-guard.ts";

export type Config = {
  server_name: string;
  port: number;
  owner_login: string; // 空なら TCP は全部 403
  public_origin: string;
  timezone: string | null; // IANA の名前。null = 機械の時刻帯
  approval_timeout_min: number;
  accounts: Record<string, string>; // 基盤 → 設定に書いた名前
  webhook_url: string; // 空なら送らない。ログに出さない
  // env_allow: user の設定の env で子に渡す名前。permission_mode: 承認の形（docs/design/discord.md §3.5）。
  // "auto" = Claude のオートモード + カードに残す 4 種だけカード ／ "cards" = 今の判定のまま全部カード（オートモードを使わない退き先）
  claude: { disable_hooks: boolean; model: string | null; effort: string | null; env_allow: string[]; permission_mode: PermissionModeSetting };
  scope: { memory_max: string; tasks_max: number };
  // Discord（docs/design/discord.md §3.4）。オーナーとサーバーの id。空なら未設定（via=discord の承認は全部 403）。API から書けない
  discord: { owner_user_id: string; guild_id: string };
};

export type PermissionModeSetting = "auto" | "cards";
export const PERMISSION_MODES: readonly PermissionModeSetting[] = ["auto", "cards"];

const DEFAULTS: Omit<Config, "server_name"> = {
  port: 8810,
  owner_login: "",
  public_origin: "",
  timezone: null,
  approval_timeout_min: 15,
  accounts: { claude: "main" },
  webhook_url: "",
  claude: { disable_hooks: true, model: null, effort: null, env_allow: [], permission_mode: "auto" },
  scope: { memory_max: "2G", tasks_max: 256 },
  discord: { owner_user_id: "", guild_id: "" },
};

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(key: string, why: string): never {
  throw new Error(`設定の ${key} が不正です: ${why}`);
}

function refuseUnknown(obj: Obj, known: string[], where: string): void {
  for (const k of Object.keys(obj)) if (!known.includes(k)) fail(where + k, "知らない鍵");
}

function str(obj: Obj, key: string, where: string, def: string): string {
  const v = key in obj ? obj[key] : def;
  if (typeof v !== "string") fail(where + key, "文字列でない");
  return v;
}

function strOrNull(obj: Obj, key: string, where: string, def: string | null): string | null {
  const v = key in obj ? obj[key] : def;
  if (v !== null && typeof v !== "string") fail(where + key, "文字列か null でない");
  return v;
}

function int(obj: Obj, key: string, where: string, def: number, min: number, max: number): number {
  const v = key in obj ? obj[key] : def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) fail(where + key, `${min}〜${max} の整数でない`);
  return v;
}

// 空か https:// の URL（webhook_url）。origin は加えてパス・問い・断片が無い事（public_origin）。
function httpsUrl(obj: Obj, key: string, originOnly: boolean): string {
  const v = str(obj, key, "", "");
  if (v === "") return v;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    fail(key, "URL でない");
  }
  if (u.protocol !== "https:") fail(key, "https:// でない");
  if (originOnly && u.origin !== v) fail(key, "origin でない（パスを付けない）");
  return v;
}

function sub(obj: Obj, key: string): Obj {
  const v = key in obj ? obj[key] : {};
  if (!isObj(v)) fail(key, "オブジェクトでない");
  return v;
}

export function parseConfig(raw: unknown): Config {
  if (!isObj(raw)) fail("(全体)", "オブジェクトでない");
  refuseUnknown(raw, ["server_name", ...Object.keys(DEFAULTS)], "");

  const server_name = raw.server_name;
  if (typeof server_name !== "string" || server_name === "") fail("server_name", "必須の文字列");

  const timezone = strOrNull(raw, "timezone", "", DEFAULTS.timezone);
  if (timezone !== null) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      fail("timezone", "IANA の時刻帯の名前でない");
    }
  }

  const accountsRaw = "accounts" in raw ? raw.accounts : DEFAULTS.accounts;
  if (!isObj(accountsRaw)) fail("accounts", "オブジェクトでない");
  const accounts: Record<string, string> = {};
  for (const [k, v] of Object.entries(accountsRaw)) {
    if (typeof v !== "string" || v === "") fail(`accounts.${k}`, "空でない文字列でない");
    accounts[k] = v;
  }

  const claudeRaw = sub(raw, "claude");
  refuseUnknown(claudeRaw, Object.keys(DEFAULTS.claude), "claude.");
  const disable_hooks = "disable_hooks" in claudeRaw ? claudeRaw.disable_hooks : DEFAULTS.claude.disable_hooks;
  if (typeof disable_hooks !== "boolean") fail("claude.disable_hooks", "真偽値でない");
  const allowRaw = "env_allow" in claudeRaw ? claudeRaw.env_allow : DEFAULTS.claude.env_allow;
  if (!Array.isArray(allowRaw) || allowRaw.some((n) => typeof n !== "string")) fail("claude.env_allow", "文字列の並びでない");
  const env_allow = (allowRaw as string[]).map((n) => n.trim());
  const locked = new Set(LOCKED_NAMES.map((n) => n.toUpperCase()));
  for (const n of env_allow) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) fail("claude.env_allow", "環境変数の名前（英数字と _）でない物が在る");
    if (locked.has(n.toUpperCase())) fail("claude.env_allow", `${n} は認証・行き先・置き場の名前なので入れられない`);
  }

  const permission_mode = str(claudeRaw, "permission_mode", "claude.", DEFAULTS.claude.permission_mode);
  if (!PERMISSION_MODES.includes(permission_mode as PermissionModeSetting)) fail("claude.permission_mode", "\"auto\" か \"cards\" でない");

  const scopeRaw = sub(raw, "scope");
  refuseUnknown(scopeRaw, Object.keys(DEFAULTS.scope), "scope.");
  const memory_max = str(scopeRaw, "memory_max", "scope.", DEFAULTS.scope.memory_max);
  if (!/^(?:[1-9]\d*[KMG]|infinity)$/.test(memory_max)) fail("scope.memory_max", "systemd の書式（数字 + K/M/G か infinity）でない");

  const discordRaw = sub(raw, "discord");
  refuseUnknown(discordRaw, Object.keys(DEFAULTS.discord), "discord.");
  // Discord の id（snowflake）は数字だけ。値はエラーの文に出さない
  const snowflake = (key: "owner_user_id" | "guild_id"): string => {
    const v = str(discordRaw, key, "discord.", DEFAULTS.discord[key]);
    if (v !== "" && !/^[0-9]{1,20}$/.test(v)) fail(`discord.${key}`, "空か数字だけ（20 桁まで）でない");
    return v;
  };
  const discord = { owner_user_id: snowflake("owner_user_id"), guild_id: snowflake("guild_id") };

  return {
    server_name,
    port: int(raw, "port", "", DEFAULTS.port, 1, 65535),
    owner_login: str(raw, "owner_login", "", DEFAULTS.owner_login),
    public_origin: httpsUrl(raw, "public_origin", true),
    timezone,
    approval_timeout_min: int(raw, "approval_timeout_min", "", DEFAULTS.approval_timeout_min, 1, 20),
    accounts,
    webhook_url: httpsUrl(raw, "webhook_url", false),
    claude: {
      disable_hooks,
      model: strOrNull(claudeRaw, "model", "claude.", DEFAULTS.claude.model),
      effort: strOrNull(claudeRaw, "effort", "claude.", DEFAULTS.claude.effort),
      env_allow,
      permission_mode: permission_mode as PermissionModeSetting,
    },
    scope: {
      memory_max,
      tasks_max: int(scopeRaw, "tasks_max", "scope.", DEFAULTS.scope.tasks_max, 1, 1_000_000),
    },
    discord,
  };
}

// path は paths.ts の resolvePaths().config。~/.claude の下・group / other から読める物は読まずに断る。
export function loadConfig(path: string, home: string = homedir()): Config {
  refuseUnderClaudeDir("設定", path, home);
  let text: string;
  try {
    if ((statSync(path).mode & 0o077) !== 0) {
      throw new Error("設定のファイルが group / other から読めます。chmod 600 で直してください");
    }
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === undefined) throw e;
    throw new Error(`設定を読めません: ${code === "ENOENT" ? "ファイルが無い" : `読めない（${code}）`}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("設定を読めません: JSON として読めない");
  }
  return parseConfig(raw);
}
