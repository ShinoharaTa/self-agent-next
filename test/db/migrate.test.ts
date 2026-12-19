import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { after, test } from "node:test";
import { openLedger } from "../../src/db/open.ts";
import { PORT_MIGRATIONS, PortStore } from "../../src/discord/store.ts";
import { currentVersion, listMigrations, migrate } from "../../src/db/migrate.ts";
import { newId } from "../../src/lib/id.ts";
import { makeTmpDir, openTmpDb, type TmpDir } from "../helpers/tmp-db.ts";

const TABLES = [
  "approvals", "audit", "daily_reports", "devices", "discord_commands", "grant_uses", "grants", "hand_uses", "lines", "notices", "projects",
  "quotas", "schema_migrations", "servers", "sessions", "turns",
];

// 今のコードの最新の版と、テストで足す移行の名前（版が増えても直さずに済むように）
const LATEST = listMigrations().at(-1)!.version;
const V = String(LATEST).padStart(2, "0");
const NEXT = String(LATEST + 1).padStart(3, "0");
const EXTRA = `${NEXT}-test.sql`;

const dirs: TmpDir[] = [];
after(() => dirs.forEach((d) => d.cleanup()));

function tmp(): TmpDir {
  const d = makeTmpDir();
  dirs.push(d);
  return d;
}

function tables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return rows.map((r) => r.name as string);
}

function backups(d: TmpDir): string[] {
  return readdirSync(d.dir).filter((f) => f.endsWith(".bak")).sort();
}

// 本物の移行を写し、テスト用の移行を足したフォルダを作る。
function migrationsWith(d: TmpDir, extra: Record<string, string>): string {
  const dir = join(d.dir, "migrations");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations()) copyFileSync(m.file, join(dir, basename(m.file)));
  for (const [name, sql] of Object.entries(extra)) writeFileSync(join(dir, name), sql);
  return dir;
}

function seedServer(db: DatabaseSync): string {
  const id = newId("sv");
  db.prepare("INSERT INTO servers (id, name, created_at) VALUES (?, ?, ?)").run(id, "test", 1);
  return id;
}

function seedSession(db: DatabaseSync, serverId: string, conversationId: string | null): string {
  const p = newId("p");
  db.prepare("INSERT INTO projects (id, server_id, name, path, created_at) VALUES (?, ?, ?, ?, ?)").run(p, serverId, p, "/x/" + p, 1);
  const s = newId("s");
  db.prepare(
    "INSERT INTO sessions (id, server_id, project_id, runtime, conversation_id, title, status_at, created_at) VALUES (?, ?, ?, 'claude', ?, 't', 1, 1)",
  ).run(s, serverId, p, conversationId);
  return s;
}

function insertTurn(db: DatabaseSync, sessionId: string, status: string): void {
  db.prepare("INSERT INTO turns (id, session_id, status, origin, via, prompt, created_at) VALUES (?, ?, ?, 'owner', 'web', 'x', 1)").run(
    newId("t"), sessionId, status,
  );
}

test("新しい DB を開くと 11 表が在り、schema_migrations が移行の数だけ。開き直しても変わらない", () => {
  const d = tmp();
  const db = openLedger(d.ledger);
  assert.deepEqual(tables(db), TABLES);
  assert.deepEqual(db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all().map((r) => ({ ...r })),
    listMigrations().map((m) => ({ version: m.version, name: m.name })));
  assert.deepEqual({ ...db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").get() }, { version: 1, name: "m1" });
  assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get()!.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA busy_timeout").get()!.timeout, 5000);
  const schema = db.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();
  db.close();
  assert.deepEqual(backups(d), [], "版 0 からは控えを取らない");

  const again = openLedger(d.ledger);
  assert.deepEqual(tables(again), TABLES);
  assert.equal((again.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n, listMigrations().length);
  assert.deepEqual(again.prepare("SELECT sql FROM sqlite_master ORDER BY name").all(), schema);
  again.close();
  assert.deepEqual(backups(d), []);
});

test("移行を 1 つ足して開くと控えが 1 つ増え、中身は移行前の版。同じ版の控えが在っても上書きせず 1 つ増える", () => {
  const d = tmp();
  const t = Date.UTC(2026, 11, 15, 1, 2, 3);
  const db = openLedger(d.ledger);
  const sv = seedServer(db);
  db.close();

  const dir = migrationsWith(d, { [EXTRA]: "CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;" });
  // 1 つ目の DB を 1 つ上げる
  const db2 = openLedger(d.ledger, { dir, now: () => t });
  assert.equal(currentVersion(db2), LATEST + 1);
  db2.close();
  assert.deepEqual(backups(d), [`ledger.sqlite.v${V}.20261215T010203Z.bak`]);

  const bak = new DatabaseSync(join(d.dir, `ledger.sqlite.v${V}.20261215T010203Z.bak`), { readOnly: true });
  assert.equal(currentVersion(bak), LATEST);
  assert.ok(!tables(bak).includes("extra"));
  assert.deepEqual(bak.prepare("SELECT id FROM servers").all().map((r) => r.id), [sv]);
  bak.close();

  // 同じ版の控えが既に在る（同じ秒）: 上書きせず -2 が増える
  const e = tmp();
  const name = `ledger.sqlite.v${V}.20261215T010203Z.bak`;
  openLedger(e.ledger).close();
  writeFileSync(join(e.dir, name), "earlier");
  const db3 = openLedger(e.ledger, { dir, now: () => t });
  assert.equal(currentVersion(db3), LATEST + 1);
  db3.close();
  assert.deepEqual(backups(e), [`ledger.sqlite.v${V}.20261215T010203Z-2.bak`, name]);
  assert.equal(readFileSync(join(e.dir, name), "utf8"), "earlier");
  const bak2 = new DatabaseSync(join(e.dir, `ledger.sqlite.v${V}.20261215T010203Z-2.bak`), { readOnly: true });
  assert.equal(currentVersion(bak2), LATEST);
  bak2.close();
});

test("失敗する移行は例外になり、版・行・表が元のまま（G5）。控えは残り、元の版のコードで開ける", () => {
  const d = tmp();
  const db = openLedger(d.ledger);
  const sv = seedServer(db);
  db.close();

  const dir = migrationsWith(d, {
    [`${NEXT}-broken.sql`]: "CREATE TABLE half (id INTEGER PRIMARY KEY) STRICT;\nDELETE FROM servers;\nINSERT INTO no_such_table VALUES (1);",
  });
  assert.throws(() => openLedger(d.ledger, { dir }), new RegExp(`移行 ${NEXT}-broken に失敗した（版 ${LATEST} のまま）`));
  assert.equal(backups(d).length, 1, "控えは残る");

  const back = openLedger(d.ledger); // 元の版のコードで上がる
  assert.equal(currentVersion(back), LATEST);
  assert.deepEqual(tables(back), TABLES);
  assert.deepEqual(back.prepare("SELECT id FROM servers").all().map((r) => r.id), [sv]);
  back.close();
});

test("conversation_id の重複と、1 セッションに生きたターン 2 つは制約で弾かれる", () => {
  const t = openTmpDb();
  after(t.close);
  const sv = seedServer(t.db);
  seedSession(t.db, sv, "conv-1");
  assert.throws(() => seedSession(t.db, sv, "conv-1"), /UNIQUE constraint failed/);
  seedSession(t.db, sv, null);
  seedSession(t.db, sv, null); // NULL は重なってよい

  const s = seedSession(t.db, sv, "conv-2");
  insertTurn(t.db, s, "done");
  insertTurn(t.db, s, "queued");
  for (const live of ["queued", "running", "waiting_approval"]) {
    assert.throws(() => insertTurn(t.db, s, live), /UNIQUE constraint failed/, live);
  }
  insertTurn(t.db, s, "failed"); // 終わったターンは幾つでも
  assert.throws(() => insertTurn(t.db, s, "nope"), /CHECK constraint failed/);
});

test("id は接頭辞 + 36 進の時刻 9 桁 + 乱数 8 桁で、[a-z0-9] だけ", () => {
  const id = newId("sv", Date.UTC(2026, 11, 15));
  assert.match(id, /^sv[a-z0-9]{17}$/);
  assert.equal(parseInt(id.slice(2, 11), 36), Date.UTC(2026, 11, 15));
  assert.notEqual(newId("t", 1), newId("t", 1));
  assert.match(newId("b"), /^b[a-z0-9]{17}$/); // boot_id

});

function mode(p: string): number {
  return statSync(p).mode & 0o777;
}

test("DB の版がコードより新しければ、何もせずに例外（版の数だけを出す）", () => {
  const d = tmp();
  const db = openLedger(d.ledger);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, 'future', 1)").run(LATEST + 5);
  db.close();
  assert.throws(() => openLedger(d.ledger), (e: Error) => e.message === `台帳の版 ${LATEST + 5} がコードの版 ${LATEST} より新しい（コードを上げる。台帳は変えていない）`);
  assert.deepEqual(backups(d), []);
});

test("置き場は 0700、台帳・-wal・-shm・控えは 0600", () => {
  const d = tmp();
  const ledger = join(d.dir, "data", "ledger.sqlite");
  openLedger(ledger).close();
  const dir = migrationsWith(d, { [EXTRA]: "CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;" });
  const db = openLedger(ledger, { dir });
  assert.equal(mode(join(d.dir, "data")), 0o700);
  for (const f of readdirSync(join(d.dir, "data"))) assert.equal(mode(join(d.dir, "data", f)), 0o600, f);
  assert.ok(readdirSync(join(d.dir, "data")).some((f) => f.endsWith(".bak")));
  assert.ok(readdirSync(join(d.dir, "data")).some((f) => f.endsWith("-wal")));
  db.close();
});

test("書き込みのロックが取れなければ、控えを作らずに例外", () => {
  const d = tmp();
  openLedger(d.ledger).close();
  const holder = new DatabaseSync(d.ledger);
  holder.exec("BEGIN IMMEDIATE");
  const db = new DatabaseSync(d.ledger);
  db.exec("PRAGMA busy_timeout = 0");
  const dir = migrationsWith(d, { [EXTRA]: "CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;" });
  assert.throws(() => migrate(db, d.ledger, { dir }), new RegExp(`${NEXT}-test の前に書き込みのロックを取れない`));
  assert.deepEqual(backups(d), []);
  holder.exec("ROLLBACK");
  holder.close();
  db.close();
});

test("控えには、開いたままの接続が書いて WAL にだけ在る行も入る", () => {
  const d = tmp();
  const writer = openLedger(d.ledger);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  const sv = seedServer(writer); // 閉じないので本体に写されず WAL に残る
  assert.ok(statSync(d.ledger + "-wal").size > 0);
  const dir = migrationsWith(d, { [EXTRA]: "CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;" });
  openLedger(d.ledger, { dir }).close();
  const [name] = backups(d);
  const bak = new DatabaseSync(join(d.dir, name!), { readOnly: true });
  assert.deepEqual(bak.prepare("SELECT id FROM servers").all().map((r) => r.id), [sv]);
  bak.close();
  writer.close();
});

test("busy_timeout は WAL に切り替える前に効く（他のプロセスの読み取りが外れるまで待って WAL になる）", async () => {
  const d = tmp();
  const plain = new DatabaseSync(d.ledger); // まだ WAL でない DB
  plain.exec("CREATE TABLE t (x INTEGER) STRICT; INSERT INTO t VALUES (1)");
  plain.close();
  // 別のプロセスが読み取りのロックを 300ms 持つ
  const code = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN"); db.prepare("SELECT * FROM t").all(); console.log("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`;
  const child = spawn(process.execPath, ["-e", code, d.ledger], { stdio: ["ignore", "pipe", "inherit"] });
  await once(child.stdout, "data");
  const db = openLedger(d.ledger, { dir: migrationsWith(d, {}) });
  assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  db.close();
  await once(child, "exit");
});

test("002-discord: 版 1 の台帳を上げると、旗は 0（止めた側）・カードの列は空。旗は 0 か 1 だけ", () => {
  const d = tmp();
  const dir = join(d.dir, "only1");
  mkdirSync(dir, { recursive: true });
  copyFileSync(listMigrations()[0]!.file, join(dir, basename(listMigrations()[0]!.file)));
  const v1 = openLedger(d.ledger, { dir });
  const sv = seedServer(v1);
  v1.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 2);
  assert.deepEqual({ ...db.prepare("SELECT discord_enabled FROM servers WHERE id = ?").get(sv) }, { discord_enabled: 0 });
  const cols = db.prepare("SELECT name FROM pragma_table_info('approvals')").all().map((r) => r.name);
  assert.ok(cols.includes("card_message_id") && cols.includes("card_content_sha256"));
  assert.throws(() => db.prepare("UPDATE servers SET discord_enabled = 2").run(), /CHECK constraint failed/);
  db.close();
});

test("004-grants: 版 2 の台帳を上げると札の表が出来る。オーナーの札は発言・原文・回数が要り、1 つの発言に 1 枚", () => {
  const d = tmp();
  const dir = join(d.dir, "only2");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 2)) copyFileSync(m.file, join(dir, basename(m.file)));
  const v2 = openLedger(d.ledger, { dir });
  const sv = seedServer(v2);
  v2.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 4);
  const add = (hash: string, kind: string, message: string | null, text: string | null) => db.prepare(
    "INSERT INTO grants (token_sha256, server_id, kind, message_id, text, uses_left, follow_left, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 5, 3, 1, 2)",
  ).run(hash, sv, kind, message, text);
  add("h1", "owner", "1", "x");
  assert.throws(() => add("h2", "owner", "1", "x"), /UNIQUE constraint failed/);
  assert.throws(() => add("h3", "owner", null, "x"), /CHECK constraint failed/);
  assert.throws(() => add("h4", "follow", null, null), /CHECK constraint failed/);
  assert.throws(() => db.prepare("UPDATE grants SET uses_left = -1").run(), /CHECK constraint failed/);
  // 版 2 から 003 → 004 の順に当たる
  assert.deepEqual(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => r.version).filter((v) => (v as number) <= 4), [1, 2, 3, 4]);
  db.close();
});

test("003-digest: 版 2 の台帳を上げると、ターンに digest の列が足される", () => {
  const d = tmp();
  const dir = join(d.dir, "upto2");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 2)) copyFileSync(m.file, join(dir, basename(m.file)));
  const v2 = openLedger(d.ledger, { dir });
  assert.equal(currentVersion(v2), 2);
  assert.ok(!v2.prepare("SELECT name FROM pragma_table_info('turns')").all().some((r) => r.name === "digest"));
  v2.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 3);
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('turns')").all().some((r) => r.name === "digest"));
  db.close();
});

test("005-pin: 版 4 の台帳を上げると、servers に PIN の列（未設定・数 0・開いている）と approvals に違えた数が足され、notices の kind に pin が足される", () => {
  const d = tmp();
  const dir = join(d.dir, "upto4");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 4)) copyFileSync(m.file, join(dir, basename(m.file)));
  const v4 = openLedger(d.ledger, { dir });
  const sv = seedServer(v4);
  v4.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n1', ?, 'done', 'k1', '前の知らせ', 1)").run(sv);
  assert.throws(() => v4.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n2', ?, 'pin', 'k2', 'x', 1)").run(sv), /CHECK constraint failed/);
  v4.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 5);
  // notices は作り直して kind に pin を足す（前の行は残る・索引も在る）
  assert.deepEqual(db.prepare("SELECT id, kind, body FROM notices").all().map((r) => ({ ...r })), [{ id: "n1", kind: "done", body: "前の知らせ" }]);
  db.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n2', ?, 'pin', 'k2', 'x', 1)").run(sv);
  assert.throws(() => db.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n3', ?, 'nope', 'k3', 'x', 1)").run(sv), /CHECK constraint failed/);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'notices_open'").get());
  assert.deepEqual({ ...db.prepare("SELECT pin_hash, pin_salt, pin_params, pin_set_at, pin_fails, pin_locked_at FROM servers WHERE id = ?").get(sv) },
    { pin_hash: null, pin_salt: null, pin_params: null, pin_set_at: null, pin_fails: 0, pin_locked_at: null });
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('approvals')").all().some((r) => r.name === "pin_fails"));
  assert.throws(() => db.prepare("UPDATE servers SET pin_fails = -1").run(), /CHECK constraint failed/);
  db.close();
});

test("006-reports: 版 5 の台帳を上げると、grant_uses に turn_id・hand_uses の表・notices の kind に hand が足される（前の行は残る）", () => {
  const d = tmp();
  const dir = join(d.dir, "upto5");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 5)) copyFileSync(m.file, join(dir, basename(m.file)));
  const v5 = openLedger(d.ledger, { dir });
  const sv = seedServer(v5);
  v5.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n1', ?, 'pin', 'k1', '前の知らせ', 1)").run(sv);
  assert.throws(() => v5.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n2', ?, 'hand', 'k2', 'x', 1)").run(sv), /CHECK constraint failed/);
  v5.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 6);
  assert.deepEqual(db.prepare("SELECT id, kind FROM notices").all().map((r) => ({ ...r })), [{ id: "n1", kind: "pin" }]);
  db.prepare("INSERT INTO notices (id, server_id, kind, dedupe_key, body, created_at) VALUES ('n2', ?, 'hand', 'k2', 'x', 1)").run(sv);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'notices_open'").get());
  assert.ok(db.prepare("SELECT name FROM pragma_table_info('grant_uses')").all().some((r) => r.name === "turn_id"));
  db.prepare("INSERT INTO hand_uses (server_id, kind, at) VALUES (?, 'event', 1)").run(sv);
  assert.throws(() => db.prepare("INSERT INTO hand_uses (server_id, kind, at) VALUES (?, 'approve', 1)").run(sv), /CHECK constraint failed/);
  db.close();
});

test("007-daily: 版 6 の台帳を上げると、毎朝の記録（1 日 1 行）と /san の interaction の表が足される", () => {
  const d = tmp();
  const dir = join(d.dir, "upto6");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 6)) copyFileSync(m.file, join(dir, basename(m.file)));
  const v6 = openLedger(d.ledger, { dir });
  const sv = seedServer(v6);
  v6.close();
  const db = openLedger(d.ledger);
  assert.ok(currentVersion(db) >= 7);
  db.prepare("INSERT INTO daily_reports (server_id, date, from_at, to_at, body, created_at) VALUES (?, '2026-12-19', 1, 2, '{}', 3)").run(sv);
  assert.throws(() => db.prepare("INSERT INTO daily_reports (server_id, date, from_at, to_at, body, created_at) VALUES (?, '2026-12-19', 1, 2, '{}', 3)").run(sv), /UNIQUE constraint failed/);
  db.prepare("INSERT INTO discord_commands (interaction_sha256, server_id, action, at) VALUES ('h', ?, 'send', 1)").run(sv);
  assert.throws(() => db.prepare("INSERT INTO discord_commands (interaction_sha256, server_id, action, at) VALUES ('h', ?, 'stop', 1)").run(sv), /UNIQUE constraint failed/);
  db.close();
});

test("移行の番号に抜け・重なり・大文字の拡張子が在れば、何も当てずに例外", () => {
  const d = tmp();
  const gap = migrationsWith(d, { [`${String(LATEST + 2).padStart(3, "0")}-gap.sql`]: "SELECT 1;" });
  assert.throws(() => listMigrations(gap), (e: Error) => e.message.startsWith(`移行の番号が抜けている: ${NEXT} が無い`));
  assert.throws(() => openLedger(d.ledger, { dir: gap }), /移行の番号が抜けている/);
  const e = tmp();
  const dup = migrationsWith(e, { [`${NEXT}-a.sql`]: "SELECT 1;", [`${NEXT}-b.sql`]: "SELECT 1;" });
  assert.throws(() => listMigrations(dup), /移行の番号が重なっている.*ブランチを確かめる/);
  const f = tmp();
  const upper = migrationsWith(f, { [`${NEXT}-upper.SQL`]: "SELECT 1;" });
  assert.throws(() => listMigrations(upper), /NNN-名前\.sql でない: .*-upper\.SQL/);
});

test("同じ番号で名前の違う移行（別のブランチの混ざったコード）は、台帳を変えずに例外", () => {
  const d = tmp();
  const last = listMigrations().at(-1)!;
  const dir = join(d.dir, "migrations");
  mkdirSync(dir, { recursive: true });
  for (const m of listMigrations()) if (m.version !== last.version) copyFileSync(m.file, join(dir, basename(m.file)));
  writeFileSync(join(dir, `${String(last.version).padStart(3, "0")}-other.sql`), "CREATE TABLE other (id INTEGER PRIMARY KEY) STRICT;");
  openLedger(d.ledger).close();
  assert.throws(() => openLedger(d.ledger, { dir }), (e: Error) =>
    e.message === `当てた移行の名前が台帳と違う: ${String(last.version).padStart(3, "0")}-other.sql（台帳は ${basename(last.file, ".sql")}）（ブランチを確かめる。台帳は変えていない）`);
  const check = new DatabaseSync(d.ledger, { readOnly: true });
  assert.equal(currentVersion(check), LATEST);
  assert.ok(!tables(check).includes("other"));
  check.close();
  assert.deepEqual(backups(d), []);
});

test("台帳の版より小さい番号で当てた記録の無い移行が在れば、何もせずに例外（黙って飛ばさない）", () => {
  const d = tmp();
  openLedger(d.ledger).close();
  const db = new DatabaseSync(d.ledger);
  db.prepare("DELETE FROM schema_migrations WHERE version = 2").run();
  db.close();
  assert.throws(() => openLedger(d.ledger), (e: Error) => e.message === `台帳の版 ${LATEST} より小さい移行に、当てた記録が無い: 002-discord.sql（ブランチを確かめる。台帳は変えていない）`);
  assert.deepEqual(backups(d), []);
  // 足した移行も当てていない（版は元のまま）
  const dir = migrationsWith(d, { [EXTRA]: "CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT;" });
  assert.throws(() => openLedger(d.ledger, { dir }), /当てた記録が無い/);
  const check = new DatabaseSync(d.ledger, { readOnly: true });
  assert.equal(currentVersion(check), LATEST);
  assert.ok(!tables(check).includes("extra"));
  check.close();
});

test("口の DB（PortStore）も同じ守り: 当てた記録の無い移行が在れば、開かずに例外", () => {
  const d = tmp();
  const path = join(d.dir, "discord.sqlite");
  new PortStore(path).close();
  assert.ok(listMigrations(PORT_MIGRATIONS).length >= 2);
  const db = new DatabaseSync(path);
  db.prepare("DELETE FROM schema_migrations WHERE version = 1").run();
  db.close();
  assert.throws(() => new PortStore(path), /当てた記録が無い: 001-port\.sql（ブランチを確かめる。台帳は変えていない）/);
});
