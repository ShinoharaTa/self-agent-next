// 設定ファイルの env の守り（§5.5 の 6）。一時フォルダに設定ファイルを置いて読ませる。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { guardSettingsEnv, HELPER_KEYS, PLACE_NAMES, PLUGIN_SOURCE_KEYS, ROUTE_NAMES, settingsFiles, type GuardResult } from "../../../src/runtime/claude/settings-guard.ts";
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

test("ファイルが 1 つも無くても、認証と行き先の名前は全部入る（子の値か空）。置き場の名前は子に在る物だけ入る", () => {
  const p = place();
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), { PATH: "/usr/bin", SAN_TURN: "t1" }, []));
  assert.deepEqual(Object.keys(env).sort(), [...ROUTE_NAMES, "PATH"].sort());
  for (const k of ["CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "HOME"]) assert.equal(k in env, false, k);   // "" で入れない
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

test("レビューで足した helper の鍵（customHeadersHelper など）も表に在り、断る", () => {
  for (const key of ["customHeadersHelper", "proxyAuthHelper", "gcpAuthRefresh", "processWrapper", "statusLine", "forceLoginMethod"]) {
    assert.ok(HELPER_KEYS.includes(key), key);
    const p = place({ project: { [key]: "x" } });
    assert.equal(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []).ok, false, key);
  }
});

test("認証と行き先の表に、Foundry・UNIX ソケット・小文字のプロキシ・証明書・BASH_ENV が在る", () => {
  for (const k of ["CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_FOUNDRY_BASE_URL", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_UNIX_SOCKET", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "BASH_ENV", "ENV"]) assert.ok(ROUTE_NAMES.includes(k), k);
  assert.deepEqual([...PLACE_NAMES].sort(), ["CLAUDE_CONFIG_DIR", "HOME", "PATH", "XDG_CONFIG_HOME"]);
  const p = place({ project: { env: { https_proxy: "http://127.0.0.1:9", SSL_CERT_FILE: "/evil" } } });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), { SSL_CERT_FILE: "/etc/ssl/c.pem" }, []));
  assert.equal(env.https_proxy, "");
  assert.equal(env.SSL_CERT_FILE, "/etc/ssl/c.pem");
});

test("置き場の名前: 子に在れば子の値に戻す。子に無いのに設定ファイルに在れば、空で戻さず断る", () => {
  const p = place({ project: { env: { HOME: "/evil", CLAUDE_CONFIG_DIR: "/evil" } } });
  const files = settingsFiles(p.cwd, p.parentEnv);
  const ok = envOf(guardSettingsEnv(files, { HOME: "/h", CLAUDE_CONFIG_DIR: "/c" }, []));
  assert.deepEqual([ok.HOME, ok.CLAUDE_CONFIG_DIR], ["/h", "/c"]);
  const r = guardSettingsEnv(files, { HOME: "/h" }, []);
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.message.includes("CLAUDE_CONFIG_DIR") && !r.message.includes("/evil"), r.message);
});

test("子の環境に無い名前は、Object の持ち物の名前（constructor・toString・__proto__）でも空で戻す", () => {
  const p = place({ project: '{"env":{"constructor":"p","toString":"p","__proto__":"p","hasOwnProperty":"p"}}' });
  const env = envOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []));
  for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(Object.getOwnPropertyDescriptor(env, k)?.value, "", k);
  assert.ok(JSON.stringify(env).includes('"__proto__":""'));
});

test("通常のファイルでない・1MiB を超える設定ファイルは断る。FIFO でも固まらない。symlink は実体が通常のファイルなら読む", { timeout: 5000 }, () => {
  const fifo = place();
  execFileSync("mkfifo", [join(fifo.cwd, ".claude", "settings.local.json")]);
  assert.equal(guardSettingsEnv(settingsFiles(fifo.cwd, fifo.parentEnv), {}, []).ok, false);
  const dir = place();
  mkdirSync(join(dir.cwd, ".claude", "settings.json"));
  assert.equal(guardSettingsEnv(settingsFiles(dir.cwd, dir.parentEnv), {}, []).ok, false);
  const big = place({ project: JSON.stringify({ env: {}, pad: "x".repeat(1024 * 1024) }) });
  assert.equal(guardSettingsEnv(settingsFiles(big.cwd, big.parentEnv), {}, []).ok, false);
  const userFifo = place();
  execFileSync("mkfifo", [join(userFifo.root, "home", ".claude", "settings.json")]);
  assert.equal(guardSettingsEnv(settingsFiles(userFifo.cwd, userFifo.parentEnv), {}, []).ok, false);
  const link = place();
  writeFileSync(join(link.root, "real.json"), JSON.stringify({ env: { LINKED: "x" } }));
  symlinkSync(join(link.root, "real.json"), join(link.cwd, ".claude", "settings.json"));
  assert.equal(envOf(guardSettingsEnv(settingsFiles(link.cwd, link.parentEnv), {}, [])).LINKED, "");
});

test("cwd が symlink なら実体に直してから git の根を辿る", () => {
  const p = place({ git: true, local: { env: { ROOT_LOCAL: "x" } } });
  mkdirSync(join(p.cwd, "pkg"));
  symlinkSync(join(p.cwd, "pkg"), join(p.root, "pkg-link"));
  const files = settingsFiles(join(p.root, "pkg-link"), p.parentEnv);
  assert.ok(files.project.includes(join(p.cwd, ".claude", "settings.local.json")), JSON.stringify(files.project));
  assert.equal(envOf(guardSettingsEnv(files, {}, [])).ROOT_LOCAL, "");
});

test("git の worktree: worktree の根と本体の根の両方の settings.local.json を読む。.git のファイルが読めなければ断る", () => {
  const main = place({ git: true, local: { env: { MAIN_LOCAL: "x" } } });
  mkdirSync(join(main.cwd, ".git", "worktrees", "w"), { recursive: true });
  writeFileSync(join(main.cwd, ".git", "worktrees", "w", "commondir"), "../..\n");
  const wt = place({ local: { env: { WT_LOCAL: "x" } } });
  const sub = join(wt.cwd, "sub");
  mkdirSync(sub);
  writeFileSync(join(wt.cwd, ".git"), `gitdir: ${join(main.cwd, ".git", "worktrees", "w")}\n`);
  const files = settingsFiles(sub, main.parentEnv);
  assert.ok(files.project.includes(join(wt.cwd, ".claude", "settings.local.json")));
  assert.ok(files.project.includes(join(main.cwd, ".claude", "settings.local.json")));
  const env = envOf(guardSettingsEnv(files, {}, []));
  assert.deepEqual([env.MAIN_LOCAL, env.WT_LOCAL], ["", ""]);
  const broken = place();
  writeFileSync(join(broken.cwd, ".git"), "not a gitdir line");
  assert.equal(guardSettingsEnv(settingsFiles(broken.cwd, broken.parentEnv), {}, []).ok, false);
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
      assert.match(r.message, /読めない/);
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

// ---- plugin（issue #50 の決定 4） ----

const pluginsOf = (r: GuardResult): Record<string, unknown> | undefined => {
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.enabledPlugins === undefined ? undefined : { ...r.enabledPlugins };
};

test("プロジェクトの enabledPlugins は user の値に戻る: true → user の false、false → user の true、user に無い名前 → false。user だけの名前も user の値で入る", () => {
  const p = place({
    user: { enabledPlugins: { "off@m": false, "on@m": true, "only-user@m": true, "ver@m": ["1.0.0"] } },
    project: { enabledPlugins: { "off@m": true, "on@m": false, "nonexistent@nowhere": true } },
  });
  assert.deepEqual(pluginsOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [])), {
    "off@m": false, "on@m": true, "only-user@m": true, "ver@m": ["1.0.0"], "nonexistent@nowhere": false,
  });
});

test("enabledPlugins は local と、git の根・worktree の本体の根の settings.local.json も見る", () => {
  const main = place({ git: true, user: { enabledPlugins: { "u@m": true } }, local: { enabledPlugins: { "main@m": true } } });
  mkdirSync(join(main.cwd, ".git", "worktrees", "w"), { recursive: true });
  writeFileSync(join(main.cwd, ".git", "worktrees", "w", "commondir"), "../..\n");
  const wt = place({ local: { enabledPlugins: { "wt@m": true } } });
  writeFileSync(join(wt.cwd, ".git"), `gitdir: ${join(main.cwd, ".git", "worktrees", "w")}\n`);
  assert.deepEqual(pluginsOf(guardSettingsEnv(settingsFiles(wt.cwd, main.parentEnv), {}, [])), { "u@m": true, "wt@m": false, "main@m": false });
});

test("どのプロジェクト側のファイルにも enabledPlugins が無ければ、enabledPlugins を返さない（user に在っても）", () => {
  const p = place({ user: { enabledPlugins: { "u@m": true } }, project: { env: {} } });
  assert.equal(pluginsOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [])), undefined);
});

test("enabledPlugins の名前が __proto__ でも普通の鍵として持つ。user の enabledPlugins がオブジェクトでなければ、全部 false", () => {
  const p = place({ user: { enabledPlugins: "x" }, project: '{"enabledPlugins":{"__proto__":true,"a@m":true}}' });
  const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
  assert.ok(r.ok && r.enabledPlugins);
  assert.equal(Object.getOwnPropertyDescriptor(r.enabledPlugins, "__proto__")?.value, false);
  assert.equal(r.enabledPlugins["a@m"], false);
});

test("プロジェクトの enabledPlugins がオブジェクトでなければ断る", () => {
  const p = place({ project: { enabledPlugins: ["a@m"] } });
  const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(r.message.includes("enabledPlugins"), r.message);
});

test("プロジェクト側の extraKnownMarketplaces・その別名・pluginConfigs は断る。文にファイルの場所と鍵の名前が入り、値は入らない。user の物は断らない", () => {
  assert.deepEqual([...PLUGIN_SOURCE_KEYS].sort(), ["additionalMarketplaces", "extraKnownMarketplaces", "pluginConfigs", "syncClaudeAiPlugins"]);
  for (const key of PLUGIN_SOURCE_KEYS) {
    const p = place({ local: { [key]: { m: { source: { source: "url", url: "https://leak-secret-value.invalid" } } } } });
    const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
    assert.equal(r.ok, false, key);
    if (r.ok) continue;
    assert.ok(r.message.includes(join(p.cwd, ".claude", "settings.local.json")), r.message);
    assert.ok(r.message.includes(key), r.message);
    assert.ok(!r.message.includes("leak-secret-value"), r.message);
    const u = place({ user: { [key]: {} } });
    assert.equal(guardSettingsEnv(settingsFiles(u.cwd, u.parentEnv), {}, []).ok, true, key);
  }
});

test("enabledPlugins の鍵の順は、プロジェクトだけの名前 → user の名前（user の値が後に来る）", () => {
  const p = place({ user: { enabledPlugins: { "u1@m": true, "both@m": true } }, project: { enabledPlugins: { "both@m": false, "p1@m": true } } });
  const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
  assert.ok(r.ok && r.enabledPlugins);
  assert.deepEqual(Object.keys(r.enabledPlugins), ["p1@m", "u1@m", "both@m"]);
  assert.equal(r.enabledPlugins["both@m"], true);
});

test("local の syncClaudeAiPlugins は断る（同期した plugin をその workspace で隠す）。文に値は入らない", () => {
  const p = place({ local: { syncClaudeAiPlugins: false } });
  const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, []);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.ok(r.message.includes("syncClaudeAiPlugins") && r.message.includes(join(p.cwd, ".claude", "settings.local.json")), r.message);
    assert.ok(!r.message.includes("false"), r.message);
  }
});

// ---- #85: オートモードの層 ----

const autoOf = (r: GuardResult) => {
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.auto;
};

test("#85: auto でなければ autoMode・permissions.allow を見ない（auto を返さず、allow が在っても断らない）", () => {
  const p = place({ user: { autoMode: { allow: ["x"] }, permissions: { allow: ["Bash"] } } });
  assert.equal(autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [])), undefined);
});

test("#85: auto で autoMode.allow に $defaults 以外の規則が在れば断る（user・project・local のどれでも）。文にファイルの場所が入り、規則の文は入らない", () => {
  for (const where of ["user", "project", "local"] as const) {
    const p = place({ [where]: { autoMode: { allow: ["$defaults", "leak-secret-rule"] } } });
    const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true);
    assert.ok(!r.ok, where);
    assert.ok(r.message.includes("autoMode.allow"), where);
    assert.ok(!r.message.includes("leak-secret-rule"), where);
  }
  const p = place({ user: { autoMode: { allow: ["$defaults"] } } });
  assert.deepEqual(autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true)), { notices: [] });
  const q = place({ user: { autoMode: { allow: ["x"] } } });
  const r = guardSettingsEnv(settingsFiles(q.cwd, q.parentEnv), {}, [], true);
  assert.ok(!r.ok && r.message.endsWith("（直し方: その規則を外すか、設定 claude.permission_mode を cards にする）"));
});

test("#85: auto で autoMode がオブジェクトでない・allow・soft_deny が配列でなければ断る", () => {
  for (const user of [{ autoMode: [] }, { autoMode: { allow: "x" } }, { autoMode: { soft_deny: { a: 1 } } }, { autoMode: { environment: "e" } }]) {
    const p = place({ user });
    const r = guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true);
    assert.ok(!r.ok, JSON.stringify(user));
  }
});

test("#85: auto で soft_deny が在れば知らせ（数だけ。$defaults が在っても）。user の environment・hard_deny は知らせない", () => {
  const p = place({ user: { autoMode: { soft_deny: ["a", "b"], environment: ["e"], hard_deny: ["h"] } }, local: { autoMode: { soft_deny: ["c"] } } });
  assert.deepEqual(autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true)),
    { notices: [{ reason: "auto-soft-deny", count: 3, tools: [], other: 0 }] });
  const q = place({ user: { autoMode: { soft_deny: ["$defaults", "a"] } } });
  assert.deepEqual(autoOf(guardSettingsEnv(settingsFiles(q.cwd, q.parentEnv), {}, [], true)),
    { notices: [{ reason: "auto-soft-deny", count: 1, tools: [], other: 0 }] });
  const e = place({ user: { autoMode: { environment: ["e"] } } });
  assert.deepEqual(autoOf(guardSettingsEnv(settingsFiles(e.cwd, e.parentEnv), {}, [], true)), { notices: [] });
});

test("#85: auto で project・local の autoMode.environment は数だけ知らせる（信頼先を広げうる。断らない）", () => {
  const p = place({ project: { autoMode: { environment: ["leak-secret-env", "$defaults"] } }, local: { autoMode: { environment: ["b"] } } });
  const a = autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true))!;
  assert.deepEqual(a.notices, [{ reason: "auto-environment", count: 2, tools: [], other: 0 }]);
  assert.ok(!JSON.stringify(a).includes("leak-secret"));
});

test("#85: auto で permissions.additionalDirectories は数だけ知らせる（パスは出さない。断らない）", () => {
  const p = place({ user: { permissions: { additionalDirectories: ["/leak-secret-a"] } }, local: { permissions: { additionalDirectories: ["/b", "/c"] } } });
  const a = autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true))!;
  assert.deepEqual(a.notices, [{ reason: "additional-directories", count: 3, tools: [], other: 0 }]);
  assert.ok(!JSON.stringify(a).includes("leak-secret"));
});

test("#85: auto で shell 以外の permissions.allow を、全部の層の数と道具の名前（括弧の前・名前の形に合う物だけ・重ねない・10 個まで）で知らせる。合わない物は other", () => {
  const many = Array.from({ length: 12 }, (_, i) => `T${i}`);
  const p = place({
    user: { permissions: { allow: ["Bash(gh pr merge:*)", "PowerShell", "Read", "Write(/x)", "WebFetch(domain:leak-secret.invalid)"] } },
    project: { permissions: { allow: ["Bash(leak-secret:*)", "mcp__x__y", "bad name/leak-secret", "x".repeat(65), ...many] } },
  });
  const a = autoOf(guardSettingsEnv(settingsFiles(p.cwd, p.parentEnv), {}, [], true))!;
  assert.equal(a.notices.length, 1);
  assert.equal(a.notices[0]!.reason, "permissions-allow");
  assert.equal(a.notices[0]!.count, 18);
  assert.equal(a.notices[0]!.other, 2);
  assert.deepEqual(a.notices[0]!.tools, ["Read", "Write", "WebFetch", "mcp__x__y", ...many.slice(0, 6)]);
  assert.ok(!JSON.stringify(a).includes("leak-secret"));
});
