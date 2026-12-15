// 台帳を開く（docs/design/m1-core.md §1）。決まった PRAGMA を掛け、移行を当ててから返す。置き場は 0700、ファイルは 0600。
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, type MigrateOptions } from "./migrate.ts";

// 台帳と -wal・-shm を 0600 にする（在る物だけ）。
function restrict(path: string): void {
  for (const p of [path, path + "-wal", path + "-shm"]) if (existsSync(p)) chmodSync(p, 0o600);
}

export function openLedger(path: string, opts: MigrateOptions = {}): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const mode = (db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode: string }).journal_mode;
    if (path !== ":memory:" && mode !== "wal") throw new Error(`台帳が WAL にならない（${mode}）`);
    db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") restrict(path);
    migrate(db, path, opts);
    if (path !== ":memory:") restrict(path); // 移行で出来た -wal・-shm も
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
