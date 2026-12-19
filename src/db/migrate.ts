// 追記式の移行（docs/design/m1-core.md §1）。migrations/NNN-名前.sql を番号順に、1 版 = 1 トランザクションで当てる。
// 番号は 001 から抜けと重なり無しの連番。台帳の版より小さい番号で当てた記録の無い物・記録の名前と違う物が在れば、何もせずに投げる（黙って飛ばさない）。
// 版を上げる前に、書き込みのロックを取ってから VACUUM INTO で控え（0600）を取る（版 0 = 新規は取らない）。失敗したらロールバックして投げる（DB は元の版・控えは残る）。
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

export type Migration = { version: number; name: string; file: string };

// 誤りの文の後ろに付ける直し方
const FIX_BRANCH = "ブランチを確かめる。台帳は変えていない";

export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.toLowerCase().endsWith(".sql")) continue;   // .SQL などの大文字の拡張子は飛ばさず、下で誤りにする
    const m = /^(\d{3})-([a-z0-9-]+)\.sql$/.exec(file);
    if (!m) throw new Error(`移行のファイル名が NNN-名前.sql でない: ${file}（${FIX_BRANCH}）`);
    const version = Number(m[1]);
    if (version === 0) throw new Error(`移行の番号は 001 から: ${file}（${FIX_BRANCH}）`);
    if (out.some((x) => x.version === version)) throw new Error(`移行の番号が重なっている: ${file}（${FIX_BRANCH}）`);
    out.push({ version, name: m[2]!, file: join(dir, file) });
  }
  out.sort((a, b) => a.version - b.version);
  out.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`移行の番号が抜けている: ${String(i + 1).padStart(3, "0")} が無い（次は ${basename(m.file)}。${FIX_BRANCH}）`);
  });
  return out;
}

// 当てた記録（schema_migrations の行。版 → 名前）。表が無ければ空。
function recordedMigrations(db: DatabaseSync): Map<number, string> {
  const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!t) return new Map();
  return new Map(db.prepare("SELECT version, name FROM schema_migrations").all().map((r) => [Number(r.version), String(r.name)]));
}

export function currentVersion(db: DatabaseSync): number {
  const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!t) return 0;
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
  return row.v ?? 0;
}

function stamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"); // yyyymmddThhmmssZ
}

// ledger.sqlite.v<移行前の版 2 桁>.<UTC の yyyymmddThhmmssZ>.bak。在れば -2・-3 … を付け、上書きしない。
export function backupPath(dbPath: string, version: number, now: number): string {
  const base = `${dbPath}.v${String(version).padStart(2, "0")}.${stamp(now)}`;
  let p = `${base}.bak`;
  for (let n = 2; existsSync(p); n++) p = `${base}-${n}.bak`;
  return p;
}

export type MigrateOptions = { dir?: string; now?: () => number };

// 移行の前の控え。書き込みのロックは呼ぶ側が持っている（同じ接続では VACUUM できないので、読むだけの別の接続で取る）。
function backup(dbPath: string, version: number, now: number): void {
  const p = backupPath(dbPath, version, now);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    reader.prepare("VACUUM INTO ?").run(p);
  } catch (e) {
    rmSync(p, { force: true });
    throw e;
  } finally {
    reader.close();
  }
  chmodSync(p, 0o600);
}

// 当てた移行の版を返す（何もしなければ空）。DB の版がコードより新しければ何もせずに投げる。
export function migrate(db: DatabaseSync, dbPath: string, opts: MigrateOptions = {}): number[] {
  const now = opts.now ?? Date.now;
  const migrations = listMigrations(opts.dir);
  const latest = migrations.at(-1)?.version ?? 0;
  const start = currentVersion(db);
  if (start > latest) throw new Error(`台帳の版 ${start} がコードの版 ${latest} より新しい（コードを上げる。台帳は変えていない）`);
  const recorded = recordedMigrations(db);
  const missing = migrations.filter((m) => m.version <= start && !recorded.has(m.version));
  if (missing.length) throw new Error(`台帳の版 ${start} より小さい移行に、当てた記録が無い: ${missing.map((m) => basename(m.file)).join("・")}（${FIX_BRANCH}）`);
  // 同じ番号で中身の違う移行（別のブランチで同じ番号を足した、混ざったコード）
  const renamed = migrations.filter((m) => m.version <= start && recorded.get(m.version) !== m.name);
  if (renamed.length) {
    const list = renamed.map((m) => `${basename(m.file)}（台帳は ${String(m.version).padStart(3, "0")}-${recorded.get(m.version)}）`).join("・");
    throw new Error(`当てた移行の名前が台帳と違う: ${list}（${FIX_BRANCH}）`);
  }
  const applied: number[] = [];
  for (const m of migrations) {
    if (m.version <= start) continue;
    // ロックを取れてから控え → 移行。取れなければ控えを作らずに投げる
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      throw new Error(`移行 ${String(m.version).padStart(3, "0")}-${m.name} の前に書き込みのロックを取れない`, { cause: e });
    }
    let from = 0;
    try {
      from = currentVersion(db);
      if (m.version <= from) {
        db.exec("COMMIT");
        continue;
      }
      // 新規（この回の始まりが版 0）は、途中の版でも控えを取らない
      if (start > 0 && from > 0 && dbPath !== ":memory:") backup(dbPath, from, now());
      db.exec(readFileSync(m.file, "utf8"));
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, now());
      db.exec("COMMIT");
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw new Error(`移行 ${String(m.version).padStart(3, "0")}-${m.name} に失敗した（版 ${from} のまま）`, { cause: e });
    }
    applied.push(m.version);
  }
  return applied;
}
