// 追記式の移行（docs/design/m1-core.md §1）。migrations/NNN-名前.sql を番号順に、1 版 = 1 トランザクションで当てる。
// 版を上げる前に VACUUM INTO で控えを取る（版 0 = 新規は取らない）。失敗したらロールバックして投げる（DB は元の版・控えは残る）。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";

export const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

export type Migration = { version: number; name: string; file: string };

export function listMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const out: Migration[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".sql")) continue;
    const m = /^(\d{3})-([a-z0-9-]+)\.sql$/.exec(file);
    if (!m) throw new Error(`移行のファイル名が NNN-名前.sql でない: ${file}`);
    const version = Number(m[1]);
    if (version === 0) throw new Error(`移行の番号は 001 から: ${file}`);
    if (out.some((x) => x.version === version)) throw new Error(`移行の番号が重なっている: ${file}`);
    out.push({ version, name: m[2]!, file: join(dir, file) });
  }
  return out.sort((a, b) => a.version - b.version);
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

// 当てた移行の版を返す（何もしなければ空）。
export function migrate(db: DatabaseSync, dbPath: string, opts: MigrateOptions = {}): number[] {
  const now = opts.now ?? Date.now;
  const applied: number[] = [];
  for (const m of listMigrations(opts.dir)) {
    const from = currentVersion(db);
    if (m.version <= from) continue;
    if (from > 0 && dbPath !== ":memory:") db.prepare("VACUUM INTO ?").run(backupPath(dbPath, from, now()));
    const sql = readFileSync(m.file, "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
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
