import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadConfig, parseConfig } from "../src/config.ts";
import { makeTmpDir } from "./helpers/tmp-db.ts";

const tmp = makeTmpDir();
after(tmp.cleanup);
const home = join(tmp.dir, "home");
mkdirSync(join(home, ".claude"), { recursive: true });

test("server_name だけで、ほかは §8 の既定で埋まる", () => {
  assert.deepEqual(parseConfig({ server_name: "n100" }), {
    server_name: "n100",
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
  });
});

test("discord（D2a）: id は空か数字だけ。知らない鍵・数字でない値は、値を出さずに断る", () => {
  // 明らかな偽の id
  assert.deepEqual(parseConfig({ server_name: "n", discord: { owner_user_id: "1111" } }).discord, { owner_user_id: "1111", guild_id: "" });
  assert.throws(() => parseConfig({ server_name: "n", discord: { owner_user_id: "abc-secret" } }), (e: Error) => /discord\.owner_user_id が不正です/.test(e.message) && !e.message.includes("abc-secret"));
  assert.throws(() => parseConfig({ server_name: "n", discord: { guild_id: 1 } }), /discord\.guild_id が不正です/);
  assert.throws(() => parseConfig({ server_name: "n", discord: { owner_user_id: "1".repeat(21) } }), /discord\.owner_user_id/);
  assert.throws(() => parseConfig({ server_name: "n", discord: { token: "x" } }), /discord\.token が不正です: 知らない鍵/);
  assert.throws(() => parseConfig({ server_name: "n", discord: [] }), /discord が不正です/);
});

test("書いた値が入り、入れ子の省いた鍵は既定", () => {
  const c = parseConfig({
    server_name: "n100", port: 9000, timezone: "Asia/Tokyo", accounts: { claude: "sub" },
    claude: { model: "opus" }, scope: { tasks_max: 64 },
  });
  assert.equal(c.port, 9000);
  assert.equal(c.timezone, "Asia/Tokyo");
  assert.deepEqual(c.accounts, { claude: "sub" });
  assert.deepEqual(c.claude, { disable_hooks: true, model: "opus", effort: null, env_allow: [], permission_mode: "auto" });
  assert.deepEqual(c.scope, { memory_max: "2G", tasks_max: 64 });
});

test("知らない鍵はエラー（上の段も入れ子も）", () => {
  assert.throws(() => parseConfig({ server_name: "n", extra: 1 }), /設定の extra が不正です: 知らない鍵/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { hooks: false } }), /claude\.hooks が不正です: 知らない鍵/);
  assert.throws(() => parseConfig({ server_name: "n", scope: { cpu: 1 } }), /scope\.cpu が不正です: 知らない鍵/);
});

test("claude.env_allow: 名前の並びを受ける。認証と行き先の名前（#38 の b）・文字列でない物は断る", () => {
  assert.deepEqual(parseConfig({ server_name: "n", claude: { env_allow: ["MY_TOOL_HOME"] } }).claude.env_allow, ["MY_TOOL_HOME"]);
  for (const name of ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "HTTPS_PROXY", "PATH", "LD_PRELOAD"]) {
    assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: ["OK", name] } }), new RegExp(`claude\\.env_allow が不正です: ${name} は`));
  }
  assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: "X" } }), /claude\.env_allow/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: [1] } }), /claude\.env_allow/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: [""] } }), /claude\.env_allow/);
  assert.deepEqual(parseConfig({ server_name: "n", claude: { env_allow: [" MY_TOOL_HOME "] } }).claude.env_allow, ["MY_TOOL_HOME"]);
  for (const name of [" https_proxy ", "anthropic_base_url", "Home", "CLAUDE_CONFIG_DIR", "BASH_ENV", "ANTHROPIC_FOUNDRY_API_KEY"]) {
    assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: [name] } }), /claude\.env_allow が不正です: .* は認証/, name);
  }
  for (const name of ["A-B", "1X", "A B", "X=1"]) assert.throws(() => parseConfig({ server_name: "n", claude: { env_allow: [name] } }), /環境変数の名前/, name);
});

test("型の違い・必須の欠けはエラーで、値を文に出さない", () => {
  assert.throws(() => parseConfig({}), /server_name/);
  assert.throws(() => parseConfig({ server_name: "n", port: "8810" }), /port/);
  assert.throws(() => parseConfig({ server_name: "n", port: 70000 }), /port/);
  assert.throws(() => parseConfig({ server_name: "n", timezone: "Mars/Base" }), /timezone/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { disable_hooks: "yes" } }), /claude\.disable_hooks/);
  assert.throws(() => parseConfig({ server_name: "n", accounts: { claude: 1 } }), /accounts\.claude/);
  assert.throws(() => parseConfig([]), /全体/);
  const secret = "https://example.invalid/hook/abc";
  assert.throws(
    () => parseConfig({ server_name: "n", webhook_url: 1, owner_login: secret }),
    (e: Error) => e.message.includes("webhook_url") && !e.message.includes(secret),
  );
});

test("ファイルから読む。無い・JSON でない・~/.claude の下はエラー", () => {
  const file = join(tmp.dir, "config.json");
  writeFileSync(file, JSON.stringify({ server_name: "n100" }), { mode: 0o600 });
  assert.equal(loadConfig(file, home).server_name, "n100");
  assert.throws(() => loadConfig(join(tmp.dir, "none.json"), home), /ファイルが無い/);
  writeFileSync(join(tmp.dir, "bad.json"), "{", { mode: 0o600 });
  assert.throws(() => loadConfig(join(tmp.dir, "bad.json"), home), /JSON として読めない/);
  const under = join(home, ".claude", "config.json");
  writeFileSync(under, JSON.stringify({ server_name: "n100" }));
  assert.throws(() => loadConfig(under, home), /設定 を ~\/.claude の下に置けません/);
});

test("approval_timeout_min は 1〜20（§5.6）", () => {
  assert.equal(parseConfig({ server_name: "n", approval_timeout_min: 1 }).approval_timeout_min, 1);
  assert.equal(parseConfig({ server_name: "n", approval_timeout_min: 20 }).approval_timeout_min, 20);
  assert.throws(() => parseConfig({ server_name: "n", approval_timeout_min: 0 }), /approval_timeout_min/);
  assert.throws(() => parseConfig({ server_name: "n", approval_timeout_min: 21 }), /approval_timeout_min/);
});

test("group / other から読める設定は断り、直し方だけを出す（パスは出さない）", () => {
  const file = join(tmp.dir, "open.json");
  writeFileSync(file, JSON.stringify({ server_name: "n100" }));
  chmodSync(file, 0o640);
  assert.throws(() => loadConfig(file, home), (e: Error) => /chmod 600/.test(e.message) && !e.message.includes(tmp.dir));
  chmodSync(file, 0o600);
  assert.equal(loadConfig(file, home).server_name, "n100");
});

test("ENOENT 以外の読み込みエラーは「読めない」の文", () => {
  // フォルダを設定として読むと EISDIR（root で動くと EACCES が出ないので、権限でなく種類で起こす）
  const dir = join(tmp.dir, "conf-dir");
  mkdirSync(dir, { mode: 0o700 });
  assert.throws(() => loadConfig(dir, home), (e: Error) => /設定を読めません: 読めない（EISDIR）/.test(e.message) && !e.message.includes(tmp.dir));
});

test("webhook_url・public_origin は空か https、memory_max は systemd の書式", () => {
  const ok = parseConfig({
    server_name: "n", webhook_url: "https://example.invalid/hook/x", public_origin: "https://example.invalid:9445",
    scope: { memory_max: "512M" },
  });
  assert.equal(ok.public_origin, "https://example.invalid:9445");
  assert.equal(parseConfig({ server_name: "n", scope: { memory_max: "infinity" } }).scope.memory_max, "infinity");
  assert.throws(() => parseConfig({ server_name: "n", webhook_url: "http://example.invalid/x" }), /webhook_url/);
  assert.throws(() => parseConfig({ server_name: "n", webhook_url: "not a url" }), /webhook_url/);
  assert.throws(() => parseConfig({ server_name: "n", public_origin: "https://example.invalid:9445/" }), /public_origin/);
  assert.throws(() => parseConfig({ server_name: "n", public_origin: "https://example.invalid/app" }), /public_origin/);
  assert.throws(() => parseConfig({ server_name: "n", public_origin: "http://example.invalid" }), /public_origin/);
  for (const bad of ["2", "2GB", "0G", "-1G", "1T", "Infinity", ""]) {
    assert.throws(() => parseConfig({ server_name: "n", scope: { memory_max: bad } }), /scope\.memory_max/, bad);
  }
});

test("claude.permission_mode: 既定は auto。cards を受け、ほかの値は断る（D5b。docs/design/discord.md §3.5）", () => {
  assert.equal(parseConfig({ server_name: "n" }).claude.permission_mode, "auto");
  assert.equal(parseConfig({ server_name: "n", claude: { permission_mode: "cards" } }).claude.permission_mode, "cards");
  assert.throws(() => parseConfig({ server_name: "n", claude: { permission_mode: "default" } }), /claude\.permission_mode が不正です/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { permission_mode: true } }), /claude\.permission_mode が不正です/);
});
