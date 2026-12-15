// テスト用の一時の置き場。/dev/shm（メモリの上）に作り、無ければ os.tmpdir()。
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openLedger } from "../../src/db/open.ts";
import type { MigrateOptions } from "../../src/db/migrate.ts";

export type TmpDir = { dir: string; ledger: string; cleanup: () => void };

export function makeTmpDir(): TmpDir {
  const root = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
  const dir = mkdtempSync(join(root, "san-test-"));
  return { dir, ledger: join(dir, "ledger.sqlite"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export type TmpDb = TmpDir & { db: DatabaseSync; close: () => void };

// 一時の置き場に台帳を開く。close() で閉じて置き場ごと消す。
export function openTmpDb(opts: MigrateOptions = {}): TmpDb {
  const tmp = makeTmpDir();
  const db = openLedger(tmp.ledger, opts);
  return {
    ...tmp,
    db,
    close: () => {
      if (db.isOpen) db.close();
      tmp.cleanup();
    },
  };
}
