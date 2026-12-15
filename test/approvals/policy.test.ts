import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { checkPolicy, effectivePolicy, policyProblem } from "../../src/approvals/policy.ts";
import { judge, type RuleEnv } from "../../src/approvals/rules.ts";

const home = "/san-test-home";
const env: RuleEnv = { home, dataDir: join(home, "data"), configDir: join(home, "config"), socketDir: "/san-test-run", port: 8810 };
const cwd = "/san-test-work";

test("422: bash_allow の git・gh・gh pr・sudo・npm・*・空、tools_allow の Bash・Edit・Write", () => {
  const bad: unknown[] = [
    { bash_allow: ["git"] },
    { bash_allow: ["gh"] },
    { bash_allow: ["gh pr"] },
    { bash_allow: ["gh api"] },
    { bash_allow: ["sudo"] },
    { bash_allow: ["sudo ls"] },
    { bash_allow: ["npm"] },
    { bash_allow: ["pnpm"] },
    { bash_allow: ["yarn"] },
    { bash_allow: ["docker"] },
    { bash_allow: ["systemctl"] },
    { bash_allow: ["loginctl"] },
    { bash_allow: ["tailscale"] },
    { bash_allow: ["rm"] },
    { bash_allow: ["find"] },
    { bash_allow: ["san"] },
    { bash_allow: ["npm run"] },
    { bash_allow: ["git push"] },
    { bash_allow: ["git -C x push"] },
    { bash_allow: ["git commit"] },
    { bash_allow: ["*"] },
    { bash_allow: ["git *"] },
    { bash_allow: [""] },
    { bash_allow: ["  "] },
    { bash_allow: [1] },
    { bash_allow: "npm test" },
    { bash_allow: ["env"] },
    { bash_allow: ["xargs"] },
    { bash_allow: ["bash"] },
    { bash_allow: ["sh"] },
    { bash_allow: ["eval"] },
    { bash_allow: ["nohup"] },
    { bash_allow: ["time"] },
    { bash_allow: ["timeout"] },
    { bash_allow: ["nice"] },
    { bash_allow: ["command"] },
    { bash_allow: ["exec"] },
    { bash_allow: ["npm test && git push"] },
    { bash_allow: ["X=1 npm test"] },
    { bash_allow: ["npm test > x"] },
    { bash_allow: ["$X"] },
    // git・gh は読むだけの副コマンドだけ（Blocker 2）
    { bash_allow: ["git config"] }, { bash_allow: ["git rebase"] }, { bash_allow: ["git checkout"] }, { bash_allow: ["git branch"] },
    { bash_allow: ["git stash"] }, { bash_allow: ["git submodule"] }, { bash_allow: ["git bisect"] }, { bash_allow: ["git fetch"] },
    { bash_allow: ["git pull"] }, { bash_allow: ["gh issue create"] }, { bash_allow: ["gh pr comment"] }, { bash_allow: ["gh auth"] },
    { bash_allow: ["git -C x status"] }, { bash_allow: ["gh -R o/r pr view"] },
    // 副コマンドで配る命令
    { bash_allow: ["kubectl"] }, { bash_allow: ["terraform"] }, { bash_allow: ["helm"] }, { bash_allow: ["fly"] }, { bash_allow: ["vercel"] },
    { bash_allow: ["wrangler"] }, { bash_allow: ["firebase"] }, { bash_allow: ["npx"] }, { bash_allow: ["systemd-run"] }, { bash_allow: ["source"] },
    { tools_allow: ["Monitor"] }, { tools_allow: ["Task"] }, { tools_allow: ["TaskCreate"] }, { tools_allow: ["Agent"] }, { tools_allow: ["MultiEdit"] },
    { tools_allow: ["Bash "] },
    { tools_allow: ["Bash"] },
    { tools_allow: ["Edit"] },
    { tools_allow: ["Write"] },
    { tools_allow: ["NotebookEdit"] },
    { tools_allow: ["mcp__coolify__deploy"] },
    { tools_allow: ["mcp__x__delete_item"] },
    { tools_allow: ["mcp__*"] },
    { tools_allow: [""] },
    { edit_in_cwd: "yes" },
    { other: 1 },
    [],
    null,
    "x",
  ];
  for (const raw of bad) {
    assert.ok(policyProblem(raw, env), JSON.stringify(raw));
    assert.throws(() => checkPolicy(raw, env), { status: 422, code: "invalid_policy" }, JSON.stringify(raw));
  }
});

test("保存できる: npm test・npm run check・git status・WebFetch・edit_in_cwd", () => {
  const ok = {
    edit_in_cwd: false,
    bash_allow: ["npm test", "npm run check", "git status", "git diff --stat", "git branch --show-current", "gh pr view", "gh run list", "make test",
      "make", "docker ps", "echo", "jq", "tsc", "pytest", "node --test", "./scripts/x.sh", "npm run check:secrets", "san list"],
    tools_allow: ["WebFetch", "mcp__x__list_items", "mcp__x__run_command"],
  };
  assert.equal(policyProblem(ok, env), null);
  assert.deepEqual(checkPolicy(ok, env), ok);
  assert.deepEqual(checkPolicy({}, env), {});
});

test("保存した npm test で、npm test && git push は訊く・npm test && ls は通る", () => {
  const policy = checkPolicy({ bash_allow: ["npm test"] }, env);
  const run = (command: string) => judge({ cwd, policy, tool: "Bash", input: { command } }, env);
  assert.equal(run("npm test && git push").ask, true);
  assert.equal(run("npm test && git push").rule, "vcs");
  assert.equal(run("npm test && ls").ask, false);
});

test("判定の前に、だめな項目（DB に直に書かれた物）を落とす", () => {
  const raw = { bash_allow: ["git", "npm test", "*", 3, "sudo"], tools_allow: ["Bash", "WebFetch", "Write"], edit_in_cwd: "x" };
  assert.deepEqual(effectivePolicy(raw, env), { bash_allow: ["npm test"], tools_allow: ["WebFetch"] });
  assert.deepEqual(effectivePolicy("壊れた", env), {});
  assert.deepEqual(effectivePolicy({ bash_allow: "git" }, env), { bash_allow: [], tools_allow: [] });
  // bash_allow:["git"] を落とすので、git fetch（必ず訊く型ではない）も通らない
  const p = effectivePolicy({ bash_allow: ["git"] }, env);
  assert.equal(judge({ cwd, policy: p, tool: "Bash", input: { command: "git fetch" } }, env).ask, true);
});
