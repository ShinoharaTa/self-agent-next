// 台帳を開く（docs/design/m1-core.md §1）。決まった PRAGMA を掛け、移行を当ててから返す。
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, type MigrateOptions } from "./migrate.ts";

export function openLedger(path: string, opts: MigrateOptions = {}): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    migrate(db, path, opts);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}
