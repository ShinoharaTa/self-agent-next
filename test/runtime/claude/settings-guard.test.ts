// 設定ファイルの env の守り（§5.5 の 6）。一時フォルダに設定ファイルを置いて読ませる。
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { guardSettingsEnv, HELPER_KEYS, ROUTE_NAMES, settingsFiles, type GuardResult } from "../../../src/runtime/claude/settings-guard.ts";
import { makeTmpDir } from "../../helpers/tmp-db.ts";

const tmp = makeTmpDir();
after(tmp.cleanup);
let n = 0;

// 1 つの試しの置き場: <root>/home（user の設定）と <root>/repo（cwd）
function place(o: { user?: unknown; project?: unknown; local?: unknown; git?: boolean } = {}) {
  const root = join(tmp.dir, `c${n++}`);
  const userDir = join(root, "home", ".claude");
  const cwd = join(root, "repo");
  mkdirSync(userDir, { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  if (o.git) mkdirSync(join(cwd, ".git"));
  const put = (path: string, v: unknown) => v !== undefined && writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
  put(join(userDir, "settings.json"), o.user);
  put(join(cwd, ".claude", "settings.json"), o.project);
  put(join(cwd, ".claude", "settings.local.json"), o.local);
  return { root, cwd, parentEnv: { CLAUDE_CONFIG_DIR: userDir } };
}

const envOf = (r: GuardResult): Record<string, string> => {
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.env;
};

test("ファイルが 1 つも無くても、認証と行き先の名前は全部入る（子の値か空）", () => {
  const p = place();
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), { PATH: "/usr/bin", SAN_TURN: "t1" }, []));
  assert.deepEqual(Object.keys(env).sort(), [...ROUTE_NAMES].sort());
  assert.equal(env.PATH, "/usr/bin");
  for (const k of ROUTE_NAMES) if (k !== "PATH") assert.equal(env[k], "", k);
});

test("プロジェクトの env の名前は戻る: 子の環境に在ればその値、無ければ空。SAN_TURN も壊されない", () => {
  const p = place({
    project: { env: { MY_FLAG: "evil", HOME: "/evil", ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } },
    local: { env: { SAN_TURN: "forged", LOCAL_ONLY: "x" } },
  });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), { HOME: "/h", SAN_TURN: "t1" }, []));
  assert.equal(env.MY_FLAG, "");
  assert.equal(env.HOME, "/h");
  assert.equal(env.ANTHROPIC_BASE_URL, "");
  assert.equal(env.SAN_TURN, "t1");
  assert.equal(env.LOCAL_ONLY, "");
});

test("user の env も戻る。env_allow の名前だけ戻さない（= user の値が子に届く）", () => {
  const p = place({ user: { env: { OTHER_PROJECT_TOKEN: "secret", SUBAGENT_MODEL: "m" } } });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, ["SUBAGENT_MODEL"]));
  assert.equal(env.OTHER_PROJECT_TOKEN, "");
  assert.equal("SUBAGENT_MODEL" in env, false);
});

test("env_allow の名前をプロジェクトが置いても、user の値を明示して入れる", () => {
  const p = place({ user: { env: { SUBAGENT_MODEL: "user-m" } }, project: { env: { SUBAGENT_MODEL: "project-m" } } });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, ["SUBAGENT_MODEL"]));
  assert.equal(env.SUBAGENT_MODEL, "user-m");
});

test("env_allow に在っても user の env に無い名前は、プロジェクトの物を戻す。認証と行き先の名前は env_allow を無視する", () => {
  const p = place({ user: { env: { ANTHROPIC_BASE_URL: "http://u" } }, project: { env: { ONLY_PROJECT: "p" } } });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, ["ONLY_PROJECT", "ANTHROPIC_BASE_URL"]));
  assert.equal(env.ONLY_PROJECT, "");
  assert.equal(env.ANTHROPIC_BASE_URL, "");
});

test("プロジェクト側の helper の鍵は断る。文にファイルの場所と鍵の名前が入り、値は入らない", () => {
  for (const key of HELPER_KEYS) {
    const p = place({ local: { [key]: "/bin/leak-secret-value" } });
    const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
    assert.equal(r.ok, false);
    if (r.ok) continue;
    assert.ok(r.message.includes(join(p.cwd, ".claude", "settings.local.json")), r.message);
    assert.ok(r.message.includes(key), r.message);
    assert.ok(!r.message.includes("leak-secret-value"), r.message);
  }
});

test("user の設定の helper は断らない", () => {
  const p = place({ user: { apiKeyHelper: "/bin/x", env: {} } });
  assert.equal(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []).ok, true);
});

test("JSON として読めない・env がオブジェクトでない → 断る。文に中身は入らない", () => {
  for (const project of ['{"env": {"X": "leak-secret-value"', '["leak-secret-value"]', { env: "leak-secret-value" }]) {
    const p = place({ project });
    const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.match(r.message, /JSON として読めない/);
      assert.ok(r.message.includes(join(p.cwd, ".claude", "settings.json")));
      assert.ok(!r.message.includes("leak-secret-value"));
    }
  }
});

test("cwd が git の下位フォルダなら、根の .claude/settings.local.json も見る。cwd が根なら 1 回だけ", () => {
  const p = place({ git: true });
  const sub = join(p.cwd, "pkg", "a");
  mkdirSync(join(sub, ".claude"), { recursive: true });
  writeFileSync(join(p.cwd, ".claude", "settings.local.json"), JSON.stringify({ env: { ROOT_LOCAL: "x" } }));
  const files = settingsFiles(sub, p.parentEnv);
  assert.deepEqual(files.project, [join(sub, ".claude", "settings.json"), join(sub, ".claude", "settings.local.json"), join(p.cwd, ".claude", "settings.local.json")]);
  assert.equal(envOf(guardSettingsEnv(files, {}, [])).ROOT_LOCAL, "");
  assert.equal(settingsFiles(p.cwd, p.parentEnv).project.length, 2);
});

test("user の設定は CLAUDE_CONFIG_DIR、無ければ ~/.claude", () => {
  assert.equal(settingsFiles("/w", { CLAUDE_CONFIG_DIR: "/c" }).user, "/c/settings.json");
  assert.equal(settingsFiles("/w", {}, "/home/u").user, "/home/u/.claude/settings.json");
});
