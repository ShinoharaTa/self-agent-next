// 台帳の読み書きの下回り（docs/design/m1-core.md §1）。行の型・トランザクション・行の追記・自分の Server の行。
// 状態（turns.status・sessions.status）を書くのは state.ts だけ。ここは読むのと、状態以外の書き込み。
import type { DatabaseSync } from "node:sqlite";
import { newId } from "../lib/id.ts";
import type { Bus, BusEvent, Clock } from "../ports.ts";

export type TurnStatus = "queued" | "running" | "waiting_approval" | "quota_wait" | "done" | "failed" | "stopped" | "interrupted" | "retried";
export type SessionStatus = "idle" | "queued" | "running" | "waiting_approval" | "quota_wait" | "failed" | "interrupted";
export type LineKind = "user" | "assistant" | "tool" | "system";

export type ProjectRow = { id: string; server_id: string; name: string; path: string; runtime: string; policy: string; created_at: number };
export type SessionRow = {
  id: string; server_id: string; project_id: string; runtime: string; conversation_id: string | null; title: string;
  model: string | null; effort: string | null; prompt_hash: string | null; status: SessionStatus; status_at: number; created_at: number;
};
export type TurnRow = {
  id: string; session_id: string; status: TurnStatus; origin: "owner" | "retry"; via: string; prompt: string;
  retry_of: string | null; attempt: number; retry_due_at: number | null; owner_boot: string | null; unit: string | null;
  error_kind: string | null; error_raw: string | null; usage: string | null; digest: string | null; created_at: number; started_at: number | null; ended_at: number | null;
};
export type LineRow = { seq: number; session_id: string; turn_id: string | null; kind: LineKind; body: string; created_at: number };

// 生きているターン（1 セッションに 1 つだけ。台帳の UNIQUE INDEX と同じ）
export const LIVE: TurnStatus[] = ["queued", "running", "waiting_approval"];

// API の誤り（http は status と code をそのまま返す）。
export class CoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// core の中で持ち回る物。emit はトランザクションの中なら溜め、確定した後に流す（読み手が確定前の行を読まない）。
export type Ctx = {
  db: DatabaseSync;
  clock: Clock;
  serverId: string;
  emit(e: BusEvent): void;
  tx<T>(fn: () => T): T;   // 既にトランザクションの中なら、その一部として走る
};

export function createCtx(db: DatabaseSync, clock: Clock, bus: Bus, serverId: string): Ctx {
  let queued: BusEvent[] = [];
  return {
    db, clock, serverId,
    emit(e) {
      if (db.isTransaction) queued.push(e);
      else bus.emit(e);
    },
    tx(fn) {
      if (db.isTransaction) return fn();
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn();
        db.exec("COMMIT");
        const events = queued;
        queued = [];
        for (const e of events) bus.emit(e);
        return out;
      } catch (e) {
        if (db.isTransaction) db.exec("ROLLBACK");
        queued = [];
        throw e;
      }
    },
  };
}

// 自分の Server の行（M1 は 1 行）。無ければ作る。名前は設定の server_name に合わせる。
export function ensureServer(db: DatabaseSync, name: string, now: number): string {
  const row = db.prepare("SELECT id FROM servers ORDER BY created_at, rowid LIMIT 1").get() as { id: string } | undefined;
  if (row) {
    db.prepare("UPDATE servers SET name = ? WHERE id = ? AND name <> ?").run(name, row.id, name);
    return row.id;
  }
  const id = newId("sv", now);
  db.prepare("INSERT INTO servers (id, name, created_at) VALUES (?, ?, ?)").run(id, name, now);
  return id;
}

export function getProject(db: DatabaseSync, id: string): ProjectRow | undefined {
  return db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
}

export function getSession(db: DatabaseSync, id: string): SessionRow | undefined {
  return db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
}

export function getTurn(db: DatabaseSync, id: string): TurnRow | undefined {
  return db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as TurnRow | undefined;
}

// そのセッションの最後のターン（同じ時刻なら後に入れた方）。
export function lastTurn(db: DatabaseSync, sessionId: string): TurnRow | undefined {
  return db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(sessionId) as TurnRow | undefined;
}

// 行を 1 つ足す（追記だけ）。seq を返す。
export function appendLine(ctx: Ctx, sessionId: string, turnId: string | null, kind: LineKind, body: Record<string, unknown>): number {
  const r = ctx.db.prepare("INSERT INTO lines (session_id, turn_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(sessionId, turnId, kind, JSON.stringify(body), ctx.clock.now());
  const seq = Number(r.lastInsertRowid);
  ctx.emit({ type: "line", seq, sessionId });
  return seq;
}
