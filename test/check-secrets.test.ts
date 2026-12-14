import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { findSecretLines, scanFiles } from "../scripts/check-secrets.ts";

// 偽の値は、このファイル自体が検査に当たらないよう連結で作る。
const HITS: Record<string, string> = {
  "API キー": "key = " + "sk" + "-" + "a1B2".repeat(8),
  "GitHub のトークン": "token: " + "gh" + "p_" + "x".repeat(36),
  "GitHub の OAuth トークン": "gh" + "o_" + "Y".repeat(36),
  "Discord の Webhook": "https://" + "discord.com" + "/api/webhooks/" + "1".repeat(18) + "/abc-DEF_123",
  "Discord Bot トークン": "M" + "a".repeat(23) + "." + "b".repeat(6) + "." + "c".repeat(27),
  "秘密鍵": "-----BEGIN " + "OPENSSH PRIVATE KEY-----",
  "秘密鍵（種類なし）": "-----BEGIN " + "PRIVATE KEY-----",
  "17 桁の ID": "channel " + "9".repeat(17),
  "20 桁の ID": "user=" + "8".repeat(20),
  "tailnet のホスト名": "http://n100." + "tail0a1b2" + ".ts" + ".net:8080/",
  "メールアドレス": "contact: alice" + "@" + "example.com",
};

const MISSES: Record<string, string> = {
  "短い sk-": "sk-short",
  "16 桁の数字": "1".repeat(16),
  "21 桁の数字": "2".repeat(21),
  "小数": "0." + "3".repeat(18),
  "npm のスコープ": "@types/node",
  ".ts のファイル名": "check-secrets.ts",
  "noreply のアドレス": "1+someone" + "@" + "users.noreply.github.com",
  "平文": "ふつうの文章。PRIVATE KEY という言葉だけ",
};

function assertHits(cases: Record<string, string>): void {
  for (const [name, text] of Object.entries(cases)) assert.deepEqual(findSecretLines(text), [1], name);
}

function assertMisses(cases: Record<string, string>): void {
  for (const [name, text] of Object.entries(cases)) assert.deepEqual(findSecretLines(text), [], name);
}

test("当たる例はすべて当たる", () => assertHits(HITS));

test("当たらない例は当たらない", () => assertMisses(MISSES));

test("GitHub のトークンは gh[pousr]_ と github_pat_ を当てる", () => {
  const body = "Z".repeat(36);
  assertHits({
    ghu: "gh" + "u_" + body,
    ghs: "gh" + "s_" + body,
    ghr: "gh" + "r_" + body,
    pat: "github" + "_pat_" + "11AB" + "_" + body,
  });
});

test("Tailscale・Google・AWS・Slack・PGP の秘密を当てる", () => {
  assertHits({
    tailscale: "tskey" + "-auth-" + "k1234567CNTRL-" + "a".repeat(20),
    "Google OAuth": "GOCSPX" + "-" + "q".repeat(28),
    "Google API キー": "AI" + "za" + "S".repeat(35),
    AWS: "AK" + "IA" + "ABCDEFGHIJ234567",
    Slack: "xo" + "xb-" + "1234-5678-" + "abcdef",
    PGP: "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----",
  });
});

test("17〜20 桁の ID は文末のピリオドの前や、_ や英字の後でも当たる", () => {
  assertHits({
    文末: "ID は " + "5".repeat(18) + ".",
    英字の後: "chan" + "_" + "1".repeat(18),
    英字の直後: "id" + "7".repeat(19),
  });
  assertMisses({ "後ろが . と数字": "4".repeat(18) + ".5" });
});

test("20 万字の 1 行でも 5 秒以内に終わる", () => {
  const lines = [
    "a".repeat(200_000),
    "a.".repeat(100_000),
    "a-".repeat(100_000),
    "a@".repeat(100_000),
    "1".repeat(200_000),
  ];
  const started = Date.now();
  for (const line of lines) findSecretLines(line);
  assert.ok(Date.now() - started < 5000, `${Date.now() - started}ms`);
  // 長い行の途中に在っても当たる
  assert.deepEqual(findSecretLines("x ".repeat(3000) + HITS["API キー"] + " y".repeat(3000)), [1]);
});

test("メールアドレスの除外はドメイン側で見て、git の URL・画像の倍率・版の指定は当てない", () => {
  assertHits({ "noreply で始まる個人のアドレス": "noreply.alice" + "@" + "gmail.com" });
  assertMisses({
    anthropic: "noreply" + "@" + "anthropic.com",
    "git の URL": "git" + "@" + "github.com:owner/repo.git",
    画像の倍率: "icon" + "@" + "2x.png",
    版の指定: "typescript" + "@" + "7.0.2",
  });
});

const dir = mkdtempSync(join(tmpdir(), "check-secrets-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("ファイルを走査し、ファイル名と行番号だけを返す", () => {
  writeFileSync(join(dir, "clean.txt"), Object.values(MISSES).join("\n"));
  writeFileSync(join(dir, "dirty.txt"), ["ok", HITS["API キー"], "ok", HITS["メールアドレス"]].join("\n"));
  writeFileSync(join(dir, "bin.dat"), "\0" + HITS["API キー"]);
  const { hits } = scanFiles(dir, ["clean.txt", "dirty.txt", "bin.dat"]);
  assert.deepEqual(hits, [
    { file: "dirty.txt", line: 2 },
    { file: "dirty.txt", line: 4 },
  ]);
});

test("シンボリックリンク・無いファイル・ディレクトリは落ちずに飛ばして数える", () => {
  writeFileSync(join(dir, "target.txt"), HITS["API キー"]);
  symlinkSync(join(dir, "target.txt"), join(dir, "link.txt"));
  mkdirSync(join(dir, "submodule"));
  const result = scanFiles(dir, ["link.txt", "missing.txt", "submodule"]);
  assert.deepEqual(result, { hits: [], skipped: 3 });
});

test("import.meta.main に頼らず、直接実行したときだけ main が動く", () => {
  // import しただけでは main が動かない（動けば git を呼んで出力する）
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("./scripts/check-secrets.ts"); console.log("imported")'],
    { encoding: "utf8" },
  );
  assert.equal(out.trim(), "imported");
  const direct = execFileSync(process.execPath, ["scripts/check-secrets.ts"], { encoding: "utf8" });
  assert.match(direct, /check-secrets: \d+ ファイル/);
});
