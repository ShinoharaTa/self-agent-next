import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("当たる例はすべて当たる", () => {
  for (const [name, text] of Object.entries(HITS)) {
    assert.deepEqual(findSecretLines(text), [1], name);
  }
});

test("当たらない例は当たらない", () => {
  for (const [name, text] of Object.entries(MISSES)) {
    assert.deepEqual(findSecretLines(text), [], name);
  }
});

const dir = mkdtempSync(join(tmpdir(), "check-secrets-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("ファイルを走査し、ファイル名と行番号だけを返す", () => {
  writeFileSync(join(dir, "clean.txt"), Object.values(MISSES).join("\n"));
  writeFileSync(join(dir, "dirty.txt"), ["ok", HITS["API キー"], "ok", HITS["メールアドレス"]].join("\n"));
  writeFileSync(join(dir, "bin.dat"), "\0" + HITS["API キー"]);
  const hits = scanFiles(dir, ["clean.txt", "dirty.txt", "bin.dat"]);
  assert.deepEqual(hits, [
    { file: "dirty.txt", line: 2 },
    { file: "dirty.txt", line: 4 },
  ]);
});
