// 常駐の unit のひな形（deploy/。docs/design/m1-core.md §8 の unit・§10 の #25）。入れない・起こさない。
// 一時フォルダに埋めた物を systemd-analyze --user verify にかける（systemd が無い機械では飛ばす）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const UNIT = readFileSync(join(REPO, "deploy/self-agent-next.service"), "utf8");
const DOC = readFileSync(join(REPO, "deploy/install.md"), "utf8");

// 鍵 = 値 の行（注釈を除く）
function directives(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("[")) continue;
    const i = line.indexOf("=");
    const k = line.slice(0, i);
    out.set(k, [...(out.get(k) ?? []), line.slice(i + 1)]);
  }
  return out;
}

test("unit: 設計（§8）の値が在る", () => {
  const d = directives(UNIT);
  const one = (k: string): string | undefined => d.get(k)?.[0];
  assert.equal(one("Restart"), "always");
  assert.equal(one("RestartSec"), "5");
  assert.equal(one("MemoryMax"), "1G");
  assert.equal(one("CPUQuota"), "200%");
  assert.equal(one("StartLimitIntervalSec"), "300");
  assert.equal(one("StartLimitBurst"), "5");
  assert.equal(one("ExecStart"), "@NODE@ @REPO@/src/main.ts");
  assert.equal(one("WorkingDirectory"), "@REPO@");
  assert.equal(one("WantedBy"), "default.target");
  // 終了に上限を置く。子は別の scope に居るので、unit の cgroup だけを相手にする
  assert.match(one("TimeoutStopSec") ?? "", /^\d+$/);
  assert.ok(Number(one("TimeoutStopSec")) <= 30);
  assert.equal(one("KillMode"), "mixed");
  assert.match(one("Environment") ?? "", /^PATH=@NODE_BIN@:/);
});

test("unit と手順: 絶対のホーム・ユーザー名・ホスト名を書かない", () => {
  const user = userInfo().username;
  const host = hostname().split(".")[0]!;
  for (const [name, text] of [["unit", UNIT], ["install.md", DOC]] as const) {
    assert.doesNotMatch(text, /\/home\/[a-z]/, name);
    assert.doesNotMatch(text, /\/Users\//, name);
    assert.ok(!new RegExp(`\\b${user}\\b`).test(text), `${name} にユーザー名`);
    if (host.length >= 3) assert.ok(!new RegExp(`\\b${host}\\b`, "i").test(text), `${name} にホスト名`);
  }
  assert.doesNotMatch(UNIT, /0\.0\.0\.0/, "unit が全部に開く値を持たない");
  assert.match(DOC, /%h/, "ホームの下は %h に置き換える");
});

const hasVerify = spawnSync("systemd-analyze", ["--version"]).status === 0 && !!process.env.XDG_RUNTIME_DIR;

test("unit: 手順どおりに埋めると systemd-analyze --user verify を通る", { skip: !hasVerify && "systemd-analyze か user の manager が無い" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "san-unit-"));
  try {
    const node = process.execPath;
    const file = join(dir, "self-agent-next.service");
    writeFileSync(file, UNIT.replaceAll("@NODE_BIN@", dirname(node)).replaceAll("@NODE@", node).replaceAll("@REPO@", REPO));
    const r = spawnSync("systemd-analyze", ["--user", "verify", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(`${r.stdout}${r.stderr}`.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
