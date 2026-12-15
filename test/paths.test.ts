import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { isUnderClaudeDir, resolvePaths } from "../src/paths.ts";
import { makeTmpDir } from "./helpers/tmp-db.ts";

const tmp = makeTmpDir();
after(tmp.cleanup);
const home = join(tmp.dir, "home");
mkdirSync(join(home, ".claude"), { recursive: true });
const run = join(tmp.dir, "run");

test("既定は XDG の置き場の下", () => {
  const p = resolvePaths({ HOME: home, XDG_RUNTIME_DIR: run });
  assert.equal(p.dataDir, join(home, ".local", "share", "self-agent-next"));
  assert.equal(p.ledger, join(home, ".local", "share", "self-agent-next", "ledger.sqlite"));
  assert.equal(p.config, join(home, ".config", "self-agent-next", "config.json"));
  assert.equal(p.socket, join(run, "self-agent-next", "api.sock"));
});

test("XDG_DATA_HOME・XDG_CONFIG_HOME と、SAN_DATA_DIR・SAN_CONFIG の差し替え", () => {
  const xdg = resolvePaths({ HOME: home, XDG_RUNTIME_DIR: run, XDG_DATA_HOME: join(tmp.dir, "d"), XDG_CONFIG_HOME: join(tmp.dir, "c") });
  assert.equal(xdg.dataDir, join(tmp.dir, "d", "self-agent-next"));
  assert.equal(xdg.config, join(tmp.dir, "c", "self-agent-next", "config.json"));
  const san = resolvePaths({
    HOME: home, XDG_RUNTIME_DIR: run, XDG_DATA_HOME: join(tmp.dir, "d"),
    SAN_DATA_DIR: join(tmp.dir, "data2"), SAN_CONFIG: join(tmp.dir, "conf2.json"),
  });
  assert.equal(san.ledger, join(tmp.dir, "data2", "ledger.sqlite"));
  assert.equal(san.config, join(tmp.dir, "conf2.json"));
});

test("データ・設定の先が ~/.claude の下ならエラー（symlink の先でも）", () => {
  const base = { HOME: home, XDG_RUNTIME_DIR: run };
  assert.throws(() => resolvePaths({ ...base, SAN_DATA_DIR: join(home, ".claude", "san") }), /データの置き場 を ~\/.claude の下に置けません/);
  assert.throws(() => resolvePaths({ ...base, SAN_DATA_DIR: join(home, ".claude") }), /~\/.claude/);
  assert.throws(() => resolvePaths({ ...base, XDG_CONFIG_HOME: join(home, ".claude") }), /設定 を ~\/.claude の下に置けません/);
  const link = join(tmp.dir, "link-to-claude");
  symlinkSync(join(home, ".claude"), link);
  assert.throws(() => resolvePaths({ ...base, SAN_DATA_DIR: join(link, "x", "y") }), /~\/.claude/);
  // 名前が似ているだけの隣は通す
  assert.equal(isUnderClaudeDir(join(home, ".claude-other"), home), false);
  assert.equal(isUnderClaudeDir(join(home, ".claude", "..", "x"), home), false);
});

test("XDG_RUNTIME_DIR が無ければエラー", () => {
  assert.throws(() => resolvePaths({ HOME: home }), /XDG_RUNTIME_DIR/);
});
