import assert from "node:assert/strict";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Policy } from "../../src/ports.ts";
import { judge, mustAsk, parseBash, type RuleEnv, type Verdict } from "../../src/approvals/rules.ts";
import { makeTmpDir } from "../helpers/tmp-db.ts";
import { bashItemProblem, effectivePolicy, toolItemProblem } from "../../src/approvals/policy.ts";
import { AUTORUN_CASES, AUTORUN_TOOL_CASES, BASH_CASES, BASH_CASES_2, GLOB_CASES, ITEM_422, ITEM_OK, POLICY_CASES, POLICY_CASES_2, POLICY_ITEMS_2, SCOPE_CASES, SCOPE_ITEM_422, SCOPE_ITEM_OK, SCOPE_TOOL_CASES,
  TOOL_CASES, TOOL_CASES_2, TOOL_ITEM_422, TOOL_ITEM_OK, REMOTE_MCP_CASES, REMOTE_CLI_CASES, DISCORD_CASES, DISCORD_TOOL_CASES, REMOTE_ITEM_OK, REMOTE_ITEM_422,
  REMOTE_TOOL_ITEM_OK, REMOTE_TOOL_ITEM_422, REVIEW_BASH_CASES, REVIEW_TOOL_CASES, SELF_BODY_CASES, RECHECK_BASH_CASES, RECHECK_TOOL_CASES,
  GUARD_GAP_BASH_CASES, GUARD_GAP_TOOL_CASES } from "./cases.ts";

const tmp = makeTmpDir();
after(() => tmp.cleanup());
const home = join(tmp.dir, "home");
const run = join(tmp.dir, "run");
const cwd = join(home, "workspace", "self-agent-next");
mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
mkdirSync(join(cwd, ".claude"), { recursive: true });
writeFileSync(join(cwd, ".claude", ".credentials.json"), "");   // プロジェクトの中の資格情報（#50）
mkdirSync(join(cwd, "sub", ".claude"), { recursive: true });   // 資格情報の無い .claude
mkdirSync(join(cwd, "src"), { recursive: true });
writeFileSync(join(cwd, "src", "a.ts"), "");
mkdirSync(join(home, ".ssh"), { recursive: true });
symlinkSync(join(home, ".ssh"), join(cwd, "keys"));   // cwd の中から外の秘密へ向く symlink
const code = join(tmp.dir, "code");   // Server のコードの根（#50）
mkdirSync(join(code, "src"), { recursive: true });
mkdirSync(join(home, ".local", "bin"), { recursive: true });
symlinkSync(join(home, ".local", "bin"), join(cwd, "lb"));   // cwd の symlink → ~/.local/bin
symlinkSync(join(cwd, "src", "a.ts"), join(home, ".local", "bin", "san"));   // その中の symlink は cwd へ戻る
symlinkSync(join(home, ".bash_profile"), join(cwd, "dl"));   // 先の無い symlink
symlinkSync(join(cwd, "dl3"), join(cwd, "dl2"));   // 先の無い symlink の連なり
symlinkSync(join(home, ".config", "systemd", "user", "x.service"), join(cwd, "dl3"));
symlinkSync(join(cwd, "new.txt"), join(cwd, "dlin"));   // 先の無い symlink（cwd の中）
const env: RuleEnv = {
  home,
  dataDir: join(home, ".local", "share", "san-probe"),
  configDir: join(home, ".config", "san-probe"),
  socketDir: join(run, "san-probe"),
  port: 8810,
  codeDir: code,
};

const place = (s: string): string => s.split("${CODE}").join(code).split("${CWD}").join(cwd).split("${HOME}").join(home).split("${RUN}").join(run);
const fmt = (v: Verdict): string => (v.ask ? (v.must ? `MUST:${v.rule}${v.danger ? "!" : ""}` : `ask:${v.rule}`) : `PASS:${v.rule}`);
const bash = (command: string, policy: Policy = {}) => judge({ cwd, policy, tool: "Bash", input: { command } }, env);
const tool = (name: string, input: Record<string, unknown>, policy: Policy = {}) => judge({ cwd, policy, tool: name, input }, env);
const b = (command: string, policy: Policy = {}) => fmt(bash(command, policy));
const t = (name: string, input: Record<string, unknown>, policy: Policy = {}) => fmt(tool(name, input, policy));

// ---- 表（必ず訊く・opaque・通す・訊く）----

test(`Bash の表（${BASH_CASES.length} 件）: 必ず訊く・opaque・通すをそれぞれ 20 件以上`, () => {
  const count = (p: RegExp) => BASH_CASES.filter(([, w]) => p.test(w)).length;
  assert.ok(count(/^MUST:(?!opaque)/) >= 20);
  assert.ok(count(/^MUST:opaque/) >= 20);
  assert.ok(count(/^PASS:/) >= 20);
  const bad: string[] = [];
  for (const [cmd, want] of BASH_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
    if (want.startsWith("MUST:") && !mustAsk(cwd, "Bash", { command: place(cmd) }, env)) bad.push(`${cmd}: mustAsk が false`);
  }
  assert.deepEqual(bad, []);
});

test(`Bash の表 2（${BASH_CASES_2.length} 件）: p7 の探りと、通す命令ごとの表に無い引数 3 つ`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of BASH_CASES_2) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
  const notIn = BASH_CASES_2.slice(BASH_CASES_2.findIndex(([c]) => c === "ls --zzz"));
  assert.ok(notIn.length >= 3 * 39);
  for (const [cmd, want] of notIn) assert.notEqual(want.slice(0, 5), "PASS:", cmd);
});

test(`許可の組の項目（p8）と、全部を入れた policy での判定（${POLICY_CASES.length} 件）`, () => {
  const bad: string[] = [];
  for (const it of ITEM_OK) if (bashItemProblem(it, env) !== null) bad.push(`保存できるはず: ${it}`);
  for (const it of ITEM_422) if (bashItemProblem(it, env) === null) bad.push(`422 のはず: ${it}`);
  for (const it of TOOL_ITEM_OK) if (toolItemProblem(it, env) !== null) bad.push(`保存できるはず: ${it}`);
  for (const it of TOOL_ITEM_422) if (toolItemProblem(it, env) === null) bad.push(`422 のはず: ${it}`);
  const eff = effectivePolicy({ bash_allow: [...ITEM_OK, "git rebase", "git config", "git"], tools_allow: ["WebFetch", "Skill", "mcp__x__run_command", "Monitor"] }, env);
  for (const [cmd, want] of POLICY_CASES) {
    const got = b(place(cmd), eff);
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`p9: 許可の組の後ろの語（${POLICY_CASES_2.length} 件）`, () => {
  const eff = effectivePolicy({ bash_allow: POLICY_ITEMS_2 }, env);
  const bad: string[] = [];
  for (const [cmd, want] of POLICY_CASES_2) {
    const got = b(place(cmd), eff);
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`道具の表（${TOOL_CASES.length + TOOL_CASES_2.length} 件）`, () => {
  const bad: string[] = [];
  for (const [name, input, want] of [...TOOL_CASES, ...TOOL_CASES_2]) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`remote_destroy（D5a）: MCP の道具名 ${REMOTE_MCP_CASES.length} 件・CLI ${REMOTE_CLI_CASES.length} 件`, () => {
  assert.ok(REMOTE_MCP_CASES.length >= 30);
  assert.ok(REMOTE_CLI_CASES.length >= 60);
  const bad: string[] = [];
  for (const [name, input, want] of REMOTE_MCP_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  for (const [cmd, want] of REMOTE_CLI_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`self の足し（D5a）: Discord のホスト・systemd・口の置き場（${DISCORD_CASES.length + DISCORD_TOOL_CASES.length} 件）`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of DISCORD_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of DISCORD_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test("remote_destroy（D5a）: 許可の組・tools_allow に入れられない（422）。入れても判定は訊く", () => {
  const bad: string[] = [];
  for (const it of REMOTE_ITEM_OK) if (bashItemProblem(it, env) !== null) bad.push(`保存できるはず: ${it}（${bashItemProblem(it, env)}）`);
  for (const it of REMOTE_ITEM_422) if (bashItemProblem(it, env) === null) bad.push(`422 のはず: ${it}`);
  for (const it of REMOTE_TOOL_ITEM_OK) if (toolItemProblem(it, env) !== null) bad.push(`保存できるはず: ${it}`);
  for (const it of REMOTE_TOOL_ITEM_422) if (toolItemProblem(it, env) === null) bad.push(`422 のはず: ${it}`);
  assert.deepEqual(bad, []);
  // DB に直に書かれた形でも effectivePolicy で落ち、判定は必ず訊く
  const eff = effectivePolicy({ bash_allow: ["aws s3 rm", "kubectl delete", "gh release delete"], tools_allow: ["mcp__x__delete_item"] }, env);
  assert.deepEqual(eff.bash_allow, []);
  assert.deepEqual(eff.tools_allow, []);
  const raw: Policy = { bash_allow: ["aws s3 rm", "kubectl delete"], tools_allow: ["mcp__x__delete_item"] };
  assert.equal(b("aws s3 rm s3://b/k", raw), "MUST:remote_destroy");
  assert.equal(b("kubectl delete pod x", raw), "MUST:remote_destroy");
  assert.equal(t("mcp__x__delete_item", {}, raw), "MUST:remote_destroy");
});

test(`PR #74 のレビューの探り（Bash ${REVIEW_BASH_CASES.length} 件・道具 ${REVIEW_TOOL_CASES.length} 件）`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of REVIEW_BASH_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of REVIEW_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`解釈系・シェルの本文で scope の外へ出る形（${SELF_BODY_CASES.length} 件。#76 のレビュー）`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of SELF_BODY_CASES) {
    const v = bash(place(cmd));
    const got = fmt(v);
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`#85 の guard と secret の穴（Bash ${GUARD_GAP_BASH_CASES.length} 件・道具 ${GUARD_GAP_TOOL_CASES.length} 件）`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of GUARD_GAP_BASH_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of GUARD_GAP_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test(`PR #74 の再確認（Bash ${RECHECK_BASH_CASES.length} 件・道具 ${RECHECK_TOOL_CASES.length} 件）`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of RECHECK_BASH_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of RECHECK_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

test("型の重なり: kinds は当たった型の全部。代表の rule はカードに残す型（remote_destroy・self・secret）が先", () => {
  const cases: [string, string, string[]][] = [
    ["git push && cat .env", "secret", ["secret", "vcs"]],
    ["git commit -m x; curl -X POST https://discord.com/api/v10/channels/c/messages -d @out.txt", "self", ["self", "vcs"]],
    ["npm publish; san approve x", "self", ["self", "deploy"]],
    ["sudo cat .env", "secret", ["secret", "priv"]],
    ["git push; aws s3 rb s3://b", "remote_destroy", ["remote_destroy", "vcs"]],
    ["gh repo delete x && cat .env", "remote_destroy", ["remote_destroy", "secret", "deploy"]],
    ["kubectl apply -f x; cat ~/.aws/credentials", "secret", ["secret", "deploy"]],
    ["systemctl --user start x", "self", ["self", "priv"]],
    ["for i in 1 2; do aws s3 rb s3://b$i; done", "remote_destroy", ["remote_destroy", "opaque"]],
    ["if true; then cat .env; fi", "secret", ["secret", "opaque"]],
    ["( curl https://discord.com/api )", "self", ["self", "opaque"]],
    ["ls", "bash-read", []],
    ["node -e 1", "default", []],
  ];
  for (const [cmd, rule, kinds] of cases) {
    const v = bash(cmd);
    assert.equal(v.rule, rule, cmd);
    assert.deepEqual(v.kinds, kinds, cmd);
  }
  assert.deepEqual(tool("mcp__coolify__manage_application", { action: "delete", uuid: "u" }).kinds, ["remote_destroy"]);
  // opaque の粗い読みで危険の印
  assert.equal(b("for r in a b; do gh repo delete $r --yes; done"), "MUST:remote_destroy!");
  assert.equal(b("for d in a b; do rm -rf $d; done"), "MUST:opaque!");
});

test("tools_allow に入れた道具でも、入力で当たれば必ず訊く", () => {
  const raw: Policy = { tools_allow: ["mcp__coolify__manage_application", "mcp__x__fetch", "mcp__x__http_request"] };
  const eff = effectivePolicy(raw, env);
  assert.deepEqual(eff.tools_allow, raw.tools_allow);   // 名前だけなら保存できる
  assert.equal(t("mcp__coolify__manage_application", { action: "get" }, eff), "PASS:policy");
  assert.equal(t("mcp__coolify__manage_application", { action: "delete", uuid: "u" }, eff), "MUST:remote_destroy");
  assert.equal(t("mcp__x__http_request", { method: "DELETE", url: "https://api.example.com/x" }, eff), "MUST:remote_destroy");
  assert.equal(t("mcp__x__fetch", { url: "https://discord.com/api" }, eff), "MUST:self");
});

test(`scope の外へ出る命令（${SCOPE_CASES.length + SCOPE_TOOL_CASES.length} 件。#50）: 必ず訊く。読むだけの形は今のまま`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of SCOPE_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of SCOPE_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  for (const it of SCOPE_ITEM_OK) if (bashItemProblem(it, env) !== null) bad.push(`保存できるはず: ${it}`);
  for (const it of SCOPE_ITEM_422) if (bashItemProblem(it, env) === null) bad.push(`422 のはず: ${it}`);
  // DB に直に書かれた項目も、判定の前に落ちる
  const eff = effectivePolicy({ bash_allow: [...SCOPE_ITEM_422, ...SCOPE_ITEM_OK] }, env);
  if (JSON.stringify(eff.bash_allow) !== JSON.stringify(SCOPE_ITEM_OK)) bad.push(`effectivePolicy: ${JSON.stringify(eff.bash_allow)}`);
  for (const cmd of ["busctl --user call a b c d", "gdbus call --session x", "dbus-send x", "cgexec -g x y", "run0 x"]) {
    if (!bash(cmd, { bash_allow: [...SCOPE_ITEM_422, ...SCOPE_ITEM_OK] }).must) bad.push(`policy で通った: ${cmd}`);
  }
  assert.deepEqual(bad, []);
});

test(`読むだけの命令の引数のグロブ（${GLOB_CASES.length} 件。#50 の決定）: 実際の名前の全部が cwd の中で秘密でなければ通す`, () => {
  const g = join(home, "workspace", "globs");
  for (const d of ["src", "sub", "links", "sec", "dash", ".claude", "limits/many", "limits/locked", "pub", ".a", ".git/hooks", "pats"]) mkdirSync(join(g, d), { recursive: true });
  for (const f of ["a.md", "b.md", "README", ".env", ".hidden", ".claude/.credentials.json", "src/x.ts", "src/y.ts", "sub/z.txt", "dash/--pre=x", "pub/id_rsa", "pub/cert.pem", "pub/x.key", ".a/config", ".git/config", ".git/hooks/x", "pats/pa", "pats/pb"]) writeFileSync(join(g, f), "");
  writeFileSync(join(home, "notes.txt"), "");
  symlinkSync(join(home, "notes.txt"), join(g, "links", "out.txt"));
  symlinkSync(join(home, ".ssh"), join(g, "sec", "k"));
  for (let i = 0; i < 513; i++) writeFileSync(join(g, "limits", "many", `f${i}`), "");
  for (let d = 0; d < 10; d++) {
    mkdirSync(join(g, "limits", "wide", `d${d}`), { recursive: true });
    for (let i = 0; i < 420; i++) writeFileSync(join(g, "limits", "wide", `d${d}`, `f${i}`), "");
  }
  chmodSync(join(g, "limits", "locked"), 0o000);
  const bad: string[] = [];
  try {
    for (const [cmd, want] of GLOB_CASES) {
      const got = fmt(judge({ cwd: g, policy: {}, tool: "Bash", input: { command: place(cmd) } }, env));
      if (got !== want) bad.push(`${JSON.stringify(cmd.slice(0, 80))}: ${got}（期待 ${want}）`);
    }
  } finally {
    chmodSync(join(g, "limits", "locked"), 0o755);
  }
  assert.deepEqual(bad, []);
});

test(`自動で実行される置き場への書き込み（${AUTORUN_CASES.length + AUTORUN_TOOL_CASES.length} 件。#50 の決定 3）: 危険の印`, () => {
  const bad: string[] = [];
  for (const [cmd, want] of AUTORUN_CASES) {
    const got = b(place(cmd));
    if (got !== want) bad.push(`${JSON.stringify(cmd)}: ${got}（期待 ${want}）`);
  }
  for (const [name, input, want] of AUTORUN_TOOL_CASES) {
    const got = t(name, JSON.parse(place(input)));
    if (got !== want) bad.push(`${name} ${input}: ${got}（期待 ${want}）`);
  }
  assert.deepEqual(bad, []);
});

// ---- レビューで足した物 ----

test("S5: policy に何を入れても（DB に直に書いた形でも）必ず訊く型は訊く", () => {
  const policies: Policy[] = [
    {},
    { bash_allow: ["git"] },
    { bash_allow: ["git", "gh", "env", "bash", "sh", "eval", "sudo", "echo", "xargs", "*", ""] },
    { bash_allow: ["git push", "gh pr merge"], tools_allow: ["Bash"] },
  ];
  const cmds = ["git push", "git -C x push", "git -c a=b commit", "gh -R o/r pr merge", "env X=1 git push", 'bash -c "git push"',
    "echo x | sh", "$(git push)", "\\git push", "git 'push'"];
  for (const policy of policies) {
    for (const cmd of cmds) assert.equal(bash(cmd, policy).must, true, `${cmd} ${JSON.stringify(policy)}`);
  }
});

test("許可の組: 読んだ後の語の並びの接頭辞で比べる。全部の区切りが通れば通す", () => {
  const p: Policy = { bash_allow: ["npm test", "npm run check", "node --test"] };
  assert.equal(b("npm test", p), "PASS:policy");
  assert.equal(b("npm test -- --watch", p), "PASS:policy");
  assert.equal(b("npm test && ls", p), "PASS:policy");
  assert.equal(b("npm test 2>&1 | tail -5", p), "PASS:policy");
  assert.equal(b("node --test test/x.test.ts", p), "PASS:policy");
  assert.equal(b("npm testx", p), "ask:default");
  assert.equal(b("npm test && git push", p), "MUST:vcs");
  assert.equal(b("npm test --script-shell /tmp/x.sh", p), "MUST:exec");
  assert.equal(b("X=1 npm test", p), "ask:default");
  assert.equal(b("X=1; npm test", p), "ask:default");
  assert.equal(b("npm test $(x)", p), "MUST:opaque");
  assert.equal(b("npm test", { bash_allow: ["npm te"] }), "ask:default");
  assert.equal(b("GIT_EXTERNAL_DIFF='sh ./x.sh' git diff", { bash_allow: ["git diff"] }), "MUST:guard");   // #85
});

test("Blocker 2: 判定でも git・gh の書く副コマンドの項目は使わない（DB に直に書いた形）", () => {
  const p: Policy = { bash_allow: ["git", "git config", "git rebase", "git checkout", "git stash", "git fetch", "gh issue create", "git submodule", "git bisect"] };
  for (const cmd of ["git config alias.p push", "git config core.hooksPath x", "git fetch", "git checkout main", "gh issue create -t x", "git p"]) {
    assert.equal(bash(cmd, p).ask, true, cmd);
  }
  assert.equal(b("git rebase --exec 'git push' HEAD~1", p), "MUST:exec");
  assert.equal(b("git submodule foreach 'git push'", p), "MUST:exec");
  assert.equal(b("git bisect run git push", p), "MUST:exec");
  assert.equal(b("git fetch --upload-pack='sh x.sh' origin", p), "MUST:exec");
  assert.equal(b("git checkout -- .", p), "MUST:destroy!");
  assert.equal(b("git stash drop", p), "MUST:destroy!");
});

test("Blocker 1: 場所を差し替えた git は通さない", () => {
  for (const cmd of ["git -C sub status", "git --git-dir=sub status", "git -C /tmp/evil diff", "git --work-tree=/tmp/w status", "git --exec-path status", "GIT_DIR=x git status"]) {
    assert.equal(b(cmd), "ask:default", cmd);
    assert.equal(b(cmd, { bash_allow: ["git status", "git diff"] }), "ask:default", cmd);
  }
  assert.equal(b("git -ccore.fsmonitor=x status"), "MUST:guard");   // exec にも当たる（kinds）
});

test("Blocker 1: 裸のリポジトリの形を作る書き込みは guard", () => {
  const repo = join(cwd, "bare");
  mkdirSync(join(repo, "objects"), { recursive: true });
  mkdirSync(join(repo, "refs"), { recursive: true });
  assert.equal(t("Write", { file_path: join(repo, "config") }), "MUST:guard");
  assert.equal(t("Write", { file_path: join(repo, "HEAD") }), "MUST:guard");
  assert.equal(t("Write", { file_path: join(repo, "hooks", "post-checkout") }), "MUST:guard");
  assert.equal(t("Write", { file_path: join(cwd, "fresh", "HEAD") }), "MUST:guard");   // HEAD はどこでも
  assert.equal(b("echo x > bare/config"), "MUST:guard");
  assert.equal(t("Write", { file_path: join(cwd, "src", "config") }), "PASS:edit");
});

test("14: guard は cwd からの相対で見る（cwd が .claude/worktrees/x の下でも）", () => {
  const wt = join(cwd, ".claude", "worktrees", "x");
  mkdirSync(join(wt, ".git"), { recursive: true });
  const j = (file: string) => fmt(judge({ cwd: wt, policy: {}, tool: "Write", input: { file_path: join(wt, file) } }, env));
  assert.equal(j("src/a.ts"), "PASS:edit");
  assert.equal(j(".git/config"), "MUST:guard");
  assert.equal(j(".claude/settings.json"), "MUST:guard");
});

test("Blocker 3: 秘密の置き場の祖先を再帰で読む物は secret。cwd の中は当たらない", () => {
  for (const cmd of ["grep -r x ~", "grep -R x ~/.config", "rg x ~/.local/share", "rg --files ~", "find ~ -name x", "du -a ~/.config", "ls -R ~", "tree ~/.config", "grep -r x /", "cat ~/.config/*/hosts.yml"]) {
    assert.equal(b(cmd), "MUST:secret", cmd);
  }
  assert.equal(t("Grep", { pattern: "x", path: home }), "MUST:secret");
  assert.equal(t("Glob", { pattern: "**/*", path: join(home, ".config") }), "MUST:secret");
  assert.equal(b("grep -rn x src"), "PASS:bash-read");
  assert.equal(b("ls -R src"), "PASS:bash-read");
  assert.equal(t("Grep", { pattern: "x", path: "src" }), "PASS:read");
  assert.equal(t("Glob", { pattern: "src/**/*.ts" }), "PASS:read");
});

test("5: 秘密の表に足した物", () => {
  for (const p of ["/proc/self/environ", "/proc/1/cmdline", join(home, ".npmrc"), join(home, ".git-credentials"), join(home, ".docker", "config.json"),
    join(home, ".kube", "config"), join(home, ".aws", "x"), join(home, ".netrc"), join(home, ".gnupg", "x"), join(cwd, ".envrc"), join(cwd, "server.pem"),
    join(cwd, "tls.key"), join(cwd, "id_ed25519")]) {
    assert.equal(t("Read", { file_path: p }), "MUST:secret", p);
  }
});

test("6: tools_allow で許した道具でも、命令を受ける道具は中身を見る・自分の待ち受けへの URL は self", () => {
  assert.equal(t("WebFetch", { url: "http://127.0.0.1:8810/api/approvals/x" }, { tools_allow: ["WebFetch"] }), "MUST:self");
  for (const url of ["http://localhost/", "http://[::1]:9/", "http://0:8810/", "http://2130706433:8810/", "http://example.com:8810/"]) {
    assert.equal(t("WebFetch", { url }, { tools_allow: ["WebFetch"] }), "MUST:self", url);
  }
  assert.equal(t("WebFetch", { url: "https://example.com/" }, { tools_allow: ["WebFetch"] }), "PASS:policy");
  assert.equal(t("Monitor", { command: "git push" }, { tools_allow: ["Monitor"] }), "MUST:vcs");
  assert.equal(t("Monitor", { command: "ls" }, { tools_allow: ["Monitor"] }), "ask:default");
  assert.equal(t("mcp__x__run_command", { command: "git push" }, { tools_allow: ["mcp__x__run_command"] }), "MUST:vcs");
  assert.equal(t("mcp__x__run", { script: "rm -rf /" }), "MUST:outside!");
  assert.equal(t("mcp__x__list", {}, { tools_allow: ["mcp__x__list"] }), "PASS:policy");
  assert.equal(t("Bash", { command: "npm install" }, { tools_allow: ["Bash"] }), "ask:default");
  assert.equal(t("Write", { file_path: "src/a.ts" }, { edit_in_cwd: false, tools_allow: ["Write"] }), "ask:default");
});

test("7: 長いオプションの略と、危険の印", () => {
  const cases: [string, string][] = [
    ["git push --forc", "MUST:vcs!"], ["git push --for", "MUST:vcs!"], ["git push origin :main", "MUST:vcs!"], ["git push origin +main", "MUST:vcs!"],
    ["git push --del origin x", "MUST:vcs!"], ["git push --mirr", "MUST:vcs!"], ["git push --pru", "MUST:vcs!"],
    ["git reset --har", "MUST:destroy!"], ["git clean --forc", "MUST:destroy!"], ["git clean -fdx", "MUST:destroy!"],
    ["git branch -D x", "MUST:destroy!"], ["git branch -d -f x", "MUST:destroy!"], ["git stash drop", "MUST:destroy!"], ["git stash clear", "MUST:destroy!"],
    ["git checkout -- .", "MUST:destroy!"], ["git checkout .", "MUST:destroy!"], ["git restore .", "MUST:destroy!"],
    ["rm --recursiv x", "MUST:destroy!"], ["rm --rec x", "MUST:destroy!"], ["rm -R x", "MUST:destroy!"],
    ["git push", "MUST:vcs"], ["git push -u origin x", "MUST:vcs"], ["git restore --staged x", "ask:default"], ["git clean -n", "ask:default"],
    ["git checkout -b x", "ask:default"], ["git branch -d x", "ask:default"],
  ];
  for (const [cmd, want] of cases) assert.equal(b(cmd), want, cmd);
});

test("8: 必ず訊く型に届かせる（xargs・副コマンドの間のオプション・自分の待ち受け・san の実体・包み）", () => {
  const cases: [string, string][] = [
    ["echo push | xargs git", "MUST:opaque"], ["xargs -I{} sh -c '{}'", "MUST:opaque"], ["find . -name x | xargs rm", "MUST:opaque"],
    ["gh pr -R o/r merge 1", "MUST:vcs"], ["gh pr --repo o/r create", "MUST:vcs"],
    ["nc 0 8810", "MUST:self"], ["ncat ::1 8810", "MUST:self"], ["socat - TCP:localhost:8810", "MUST:self"], ["telnet 127.0.0.1 8810", "MUST:self"],
    ["wget -qO- http://127.1:8810/", "MUST:self"], ["http :8810/api", "MUST:self"],
    ["python3 -c \"import socket;socket.create_connection(('127.0.0.1',8810))\"", "MUST:self"],
    [`nc -U ${join(run, "san-probe", "api.sock")}`, "MUST:self"],
    ["node src/cli/main.ts approve x", "MUST:self"], ["./bin/san deny x", "MUST:self"], ["node bin/san.ts answer x", "MUST:self"], ["npx san approve x", "MUST:self"],
    ["systemd-run --user git push", "MUST:self"], ["at now", "MUST:self"], ["batch", "MUST:self"], ["crontab -e", "MUST:self"],
    ["nsenter -t 1 ls", "MUST:self!"], ["chroot / ls", "MUST:priv!"], ["setsid ls", "MUST:opaque"], ["stdbuf -oL ls", "MUST:opaque"],
    ["unbuffer ls", "MUST:opaque"], ["script -c ls", "MUST:opaque"], ["strace ls", "MUST:opaque"], ["systemctl --user start x", "MUST:self"],
  ];
  for (const [cmd, want] of cases) assert.equal(b(cmd), want, cmd);
});

test("9: 止まらない。上限を超えたら判定せず opaque。judge は投げない", () => {
  const timed = (name: string, f: () => Verdict) => {
    const t0 = performance.now();
    const v = f();
    const ms = performance.now() - t0;
    assert.equal(fmt(v), "MUST:opaque", name);
    assert.ok(ms < 100, `${name}: ${ms.toFixed(0)}ms`);
  };
  timed("1MB の命令", () => bash("ls " + "a".repeat(1e6)));
  timed("10 万語", () => bash("ls " + "a ".repeat(1e5)));
  timed("深さ 2 万の $(", () => bash("$(".repeat(2e4) + "ls" + ")".repeat(2e4)));
  timed("8KB 未満の深い $(", () => bash("ls " + "$(".repeat(2000) + "ls" + ")".repeat(2000)));
  timed("語 2001", () => bash("ls " + "a ".repeat(2001)));
  timed("パスの深さ 65", () => bash("cat " + "a/".repeat(65) + "x"));
  timed("入力 256KB 超", () => tool("Write", { file_path: "src/a.ts", content: "x".repeat(300 * 1024) }));
  let deep: unknown = "DROP TABLE x";
  for (let i = 0; i < 20000; i++) deep = { a: deep };
  timed("入れ子 2 万の入力", () => tool("mcp__x__y", deep as Record<string, unknown>));
  timed("入れ子 33 の入力", () => { let d: unknown = "x"; for (let i = 0; i < 33; i++) d = [d]; return tool("mcp__x__y", { d }); });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  timed("循環する入力", () => tool("mcp__x__y", cyclic));
  // 閉じない波括弧・長いグロブで 2 乗にならない
  const t0 = performance.now();
  bash("echo {" + ",".repeat(8000));
  bash("ls " + ".*".repeat(2000) + "z");
  assert.ok(performance.now() - t0 < 100);
});

test("12・13: 通す型に足した物と、単純な展開・グロブ", () => {
  const cases: [string, string][] = [
    ["cat a | sort | uniq -c", "PASS:bash-read"], ["cut -d, -f1 a | tr a b", "PASS:bash-read"], ["echo done", "PASS:bash-read"], ["printf '%s\\n' x", "PASS:bash-read"],
    ["test -f x && echo y", "PASS:bash-read"], ["[ -d src ]", "PASS:bash-read"], ["basename a/b", "PASS:bash-read"], ["realpath src", "PASS:bash-read"],
    ["file src/a.ts", "PASS:bash-read"], ["diff a b", "PASS:bash-read"], ["jq . a.json", "ask:default"], ["sleep 1", "PASS:bash-read"],
    ["sed -n '1,5p' f", "PASS:bash-read"], ["sed -n '/x/p' f", "PASS:bash-read"], ["git branch", "PASS:bash-read"], ["git branch -a", "PASS:bash-read"],
    ["git remote -v", "PASS:bash-read"], ["gh run list", "PASS:bash-read"], ["gh run view 1", "PASS:bash-read"], ["cd src && ls", "PASS:bash-read"],
    ["ls > out.txt", "PASS:bash-read"], ["ls >> out.txt", "PASS:bash-read"], ["echo \"$PWD\"", "PASS:bash-read"], ["echo $HOME", "PASS:bash-read"],
    ["ls src/**/*.ts", "PASS:bash-read"], ["ls */x", "PASS:bash-read"],
    // 通さない
    ["sed -i s/a/b/ f", "ask:default"], ["sed 'e x' f", "ask:default"], ["sed -n 'w out' f", "ask:default"], ["sed -n '1p;e x' f", "ask:default"],
    ["jq -f prog.jq a", "ask:default"], ["sort -o out a", "ask:default"], ["uniq a out", "ask:default"], ["date -s 2020-01-01", "ask:default"],
    ["git branch new", "ask:default"], ["git remote add x y", "ask:default"], ["cd /tmp && ls", "ask:default"], ["ls > .git/x", "MUST:guard"],
    ["ls > /etc/x", "MUST:outside!"], ["cat \"$f\"", "MUST:opaque"], ["ls $X", "MUST:opaque"], ["cat $HOME/.ssh/id", "MUST:secret"],
    ["$X", "MUST:opaque"], ["cp a $X", "MUST:opaque"], ["git log $X", "MUST:opaque"], ["cat ~/.config/*/hosts.yml", "MUST:secret"],
    ["ls > out.txt", "ask:default"],   // edit_in_cwd=false は下で
  ];
  for (const [cmd, want] of cases.slice(0, -1)) assert.equal(b(cmd), want, cmd);
  assert.equal(b("ls > out.txt", { edit_in_cwd: false }), "ask:default");
  // for・if・while は今のまま opaque
  assert.equal(b("for f in a b; do echo $f; done"), "MUST:opaque");
});

test("11: その語を副コマンドとして取る命令だけ deploy", () => {
  assert.equal(b("echo deploy"), "PASS:bash-read");
  assert.equal(b("make deploy"), "ask:default");
  assert.equal(b("node --test deploy"), "ask:default");
  for (const cmd of ["npm publish", "pnpm run deploy:prod", "docker push x", "docker image push x", "kubectl apply -f x", "helm upgrade x", "terraform apply",
    "fly deploy", "vercel --prod", "wrangler deploy", "netlify deploy", "firebase deploy", "coolify deploy"]) {
    assert.equal(b(cmd), "MUST:deploy", cmd);
  }
});

test("§5.3 の表の各行: 当たる / 当たらない（リポジトリの中の普通のファイルは self に当たらない）", () => {
  assert.equal(b("git commit -m x"), "MUST:vcs");
  assert.equal(b("git log --grep push"), "PASS:bash-read");
  assert.equal(t("mcp__coolify__deploy", {}), "MUST:deploy");
  assert.equal(t("mcp__x__list_items", {}), "ask:default");
  assert.equal(b("systemctl --user mask x"), "MUST:self");   // priv にも当たる（kinds）
  assert.equal(b("systemctl --user status x"), "ask:default");
  assert.equal(b("npx vite --host 0.0.0.0"), "MUST:listen");
  assert.equal(b("npx vite --host 127.0.0.1"), "ask:default");
  assert.equal(t("Write", { file_path: join(home, "x.txt") }), "MUST:outside");
  assert.equal(t("Write", { file_path: "keys/new" }), "MUST:secret");   // symlink の先（realpath）で見る。outside にも当たる（kinds）
  assert.equal(t("Write", { file_path: "/tmp/san-x" }), "PASS:edit");
  assert.equal(t("Write", { file_path: "src/a.ts" }, { edit_in_cwd: false }), "ask:default");
  assert.equal(t("Write", { file_path: join(cwd, ".git", "hooks", "pre-commit") }), "MUST:guard");
  assert.equal(b("cat .git/config"), "PASS:bash-read");
  assert.equal(t("Read", { file_path: "keys/id_rsa" }), "MUST:secret");
  assert.equal(b("cat src/env.ts"), "PASS:bash-read");
  assert.equal(b("find . -name '*.ts' -exec cat {} +"), "MUST:exec");
  assert.equal(b("rg --pretty foo"), "PASS:bash-read");
  assert.equal(b("git diff -c"), "PASS:bash-read");   // 副コマンドの後の -c は diff の物
  assert.equal(b("curl http://127.0.0.1:8811/"), "ask:default");
  assert.equal(b("san status"), "ask:default");
  assert.equal(b("cat src/a.ts"), "PASS:bash-read");
  assert.equal(t("Edit", { file_path: join(cwd, "src", "a.ts") }), "PASS:edit");
  assert.equal(t("Read", { file_path: join(cwd, "src", "a.ts") }), "PASS:read");
  assert.equal(b("rm -rf /tmp/x"), "MUST:destroy!");
  assert.equal(t("mcp__db__query", { sql: "DROP TABLE users" }), "MUST:destroy!");
  assert.equal(b("rm src/a.ts"), "ask:default");
  assert.equal(b("git reset --soft HEAD~1"), "ask:default");
});

test("通す read の道具と、ほかの道具", () => {
  for (const name of ["LSP", "TodoWrite", "Task", "TaskCreate", "ToolSearch", "WebSearch", "Agent", "EnterPlanMode", "ExitPlanMode"]) {
    assert.equal(tool(name, {}).ask, false, name);
  }
  assert.equal(t("WebFetch", { url: "https://x" }), "ask:default");
  assert.equal(t("Bash", {}), "MUST:opaque");
  assert.equal(t("Write", {}), "MUST:opaque");
  assert.equal(t("Read", {}), "MUST:opaque");
});

test("切り方: クォート・区切り・入れ子を区切りに分ける", () => {
  const words = (src: string) => parseBash(src).map((s) => s.words.map((w) => w.text));
  assert.deepEqual(words("a 'b c' \"d $X\" e\\ f"), [["a", "b c", "d $X", "e f"]]);
  assert.deepEqual(words("a; b && c || d | e |& f & g\nh"), [["a"], ["b"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"]]);
  assert.deepEqual(words("x $(y z) `w`"), [["y", "z"], ["w"], ["x", "$(y z)", "`w`"]]);
  assert.deepEqual(words("cat <<'E'\n$(git push)\nE\nls"), [["cat"], ["ls"]]);
});
