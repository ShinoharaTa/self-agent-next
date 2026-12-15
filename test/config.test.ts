import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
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
    claude: { disable_hooks: true, model: null, effort: null },
    scope: { memory_max: "2G", tasks_max: 256 },
  });
});

test("書いた値が入り、入れ子の省いた鍵は既定", () => {
  const c = parseConfig({
    server_name: "n100", port: 9000, timezone: "Asia/Tokyo", accounts: { claude: "sub" },
    claude: { model: "opus" }, scope: { tasks_max: 64 },
  });
  assert.equal(c.port, 9000);
  assert.equal(c.timezone, "Asia/Tokyo");
  assert.deepEqual(c.accounts, { claude: "sub" });
  assert.deepEqual(c.claude, { disable_hooks: true, model: "opus", effort: null });
  assert.deepEqual(c.scope, { memory_max: "2G", tasks_max: 64 });
});

test("知らない鍵はエラー（上の段も入れ子も）", () => {
  assert.throws(() => parseConfig({ server_name: "n", extra: 1 }), /設定の extra が不正です: 知らない鍵/);
  assert.throws(() => parseConfig({ server_name: "n", claude: { hooks: false } }), /claude\.hooks が不正です: 知らない鍵/);
  assert.throws(() => parseConfig({ server_name: "n", scope: { cpu: 1 } }), /scope\.cpu が不正です: 知らない鍵/);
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
  writeFileSync(file, JSON.stringify({ server_name: "n100" }));
  assert.equal(loadConfig(file, home).server_name, "n100");
  assert.throws(() => loadConfig(join(tmp.dir, "none.json"), home), /ファイルが無い/);
  writeFileSync(join(tmp.dir, "bad.json"), "{");
  assert.throws(() => loadConfig(join(tmp.dir, "bad.json"), home), /JSON として読めない/);
  const under = join(home, ".claude", "config.json");
  writeFileSync(under, JSON.stringify({ server_name: "n100" }));
  assert.throws(() => loadConfig(under, home), /設定 を ~\/.claude の下に置けません/);
});
