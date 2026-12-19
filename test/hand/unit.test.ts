// 右腕の unit のひな形（deploy/self-agent-next-hand.service。docs/design/discord.md §2・§8 の D9a）。入れない・起こさない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT } from "../../src/hand/main.ts";
import { DOOR_UNITS } from "../../src/os/peer.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/, "");
const UNIT = readFileSync(join(REPO, "deploy/self-agent-next-hand.service"), "utf8");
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

test("右腕の unit: Server と別の unit・1G・上げ直し・やり直せない終わりは上げ直さない・Server が見分ける名前", () => {
  const d = directives(UNIT);
  assert.equal(d.get("ExecStart"), "@NODE@ @REPO@/src/hand/main.ts");
  assert.equal(d.get("MemoryMax"), "1G");
  assert.equal(d.get("Restart"), "always");
  assert.equal(d.get("RestartPreventExitStatus"), `${EXIT.fatal} ${EXIT.disabled}`);
  assert.equal(d.get("WantedBy"), "default.target");
  for (const k of ["Requires", "BindsTo", "PartOf", "EnvironmentFile"]) assert.equal(d.has(k), false, k);
  assert.doesNotMatch(UNIT, /^Environment=.*(TOKEN|KEY)/im);
  assert.doesNotMatch(UNIT, /\/home\/[a-z]/);
  assert.equal(DOOR_UNITS["self-agent-next-hand.service"], "hand", "Server が via=hand と見分け、san discord off が止める名前");
  assert.match(DOC, /self-agent-next-hand\.service/);
  assert.match(DOC, /MESSAGE CONTENT/);
});

const hasVerify = spawnSync("systemd-analyze", ["--version"]).status === 0 && !!process.env.XDG_RUNTIME_DIR;

test("右腕の unit: 埋めると systemd-analyze --user verify を通る", { skip: !hasVerify && "systemd-analyze か user の manager が無い" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "san-unit-"));
  try {
    const node = process.execPath;
    const file = join(dir, "self-agent-next-hand.service");
    writeFileSync(file, UNIT.replaceAll("@NODE_BIN@", dirname(node)).replaceAll("@NODE@", node).replaceAll("@REPO@", REPO));
    const r = spawnSync("systemd-analyze", ["--user", "verify", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(`${r.stdout}${r.stderr}`.trim(), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
