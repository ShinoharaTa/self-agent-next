// 口の unit のひな形（deploy/self-agent-next-discord.service。docs/design/discord.md §8 の D3）。入れない・起こさない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT } from "../../src/discord/main.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const UNIT = readFileSync(join(REPO, "deploy/self-agent-next-discord.service"), "utf8");
const DOC = readFileSync(join(REPO, "deploy/install.md"), "utf8");

function directives(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("[")) continue;
    const i = line.indexOf("=");
    out.set(line.slice(0, i), line.slice(i + 1));
  }
  return out;
}

test("口の unit: Server と別の unit・256M・上げ直し・やり直せない終わりは上げ直さない", () => {
  const d = directives(UNIT);
  assert.equal(d.get("ExecStart"), "@NODE@ @REPO@/src/discord/main.ts");
  assert.equal(d.get("MemoryMax"), "256M");
  assert.equal(d.get("Restart"), "always");
  assert.equal(d.get("RestartSec"), "5");
  assert.equal(d.get("StartLimitIntervalSec"), "300");
  assert.equal(d.get("StartLimitBurst"), "5");
  assert.equal(d.get("RestartPreventExitStatus"), `${EXIT.fatal} ${EXIT.disabled}`);
  assert.equal(d.get("WantedBy"), "default.target");
  // Server を巻き込まない（Requires・BindsTo・PartOf を持たない）。トークンを unit に置かない
  for (const k of ["Requires", "BindsTo", "PartOf", "EnvironmentFile"]) assert.equal(d.has(k), false, k);
  assert.doesNotMatch(UNIT, /^Environment=.*TOKEN/im);
  assert.doesNotMatch(UNIT, /\/home\/[a-z]/);
  assert.match(DOC, /self-agent-next-discord\.service/);
  assert.match(DOC, /まだ起こさない/);
});

const hasVerify = spawnSync("systemd-analyze", ["--version"]).status === 0 && !!process.env.XDG_RUNTIME_DIR;

test("口の unit: 埋めると systemd-analyze --user verify を通る", { skip: !hasVerify && "systemd-analyze か user の manager が無い" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "san-unit-"));
  try {
    const node = process.execPath;
    const file = join(dir, "self-agent-next-discord.service");
    writeFileSync(file, UNIT.replaceAll("@NODE_BIN@", dirname(node)).replaceAll("@NODE@", node).replaceAll("@REPO@", REPO));
    const r = spawnSync("systemd-analyze", ["--user", "verify", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(`${r.stdout}${r.stderr}`.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
