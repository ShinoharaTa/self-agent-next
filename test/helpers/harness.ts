// core（#19）を組む: 一時 DB + 偽の基盤 + 偽の時計 + 偽の Scopes・Gate・QuotaPolicy。ネットワークもサインインも使わない。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { createBus } from "../../src/core/bus.ts";
import { addProject, Sessions } from "../../src/core/sessions.ts";
import { createCtx, ensureServer, type Ctx, type ProjectRow } from "../../src/core/store.ts";
import { newId } from "../../src/lib/id.ts";
import type { Ask, BusEvent, Clock, Gate, QuotaPolicy, Scopes } from "../../src/ports.ts";
import { FakeRuntime, type FakeScript, type FakeStep } from "../../src/runtime/fake.ts";
import type { Answer, Event, Runtime, RuntimeId, Usage } from "../../src/runtime/types.ts";
import { createFakeClock, type FakeClock } from "./fake-clock.ts";
import { openTmpDb, type TmpDb } from "./tmp-db.ts";

export const USAGE: Usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, modelCalls: 1, durationMs: 100 };
export const WEB = { via: "web" };

// 1 ターンの台本: started → 文 → result。
export function okTurn(conversationId: string, text = "はい"): FakeStep[] {
  return [
    { emit: { type: "started", conversationId } },
    { emit: { type: "text", text } },
    { emit: { type: "result", conversationId, usage: USAGE } },
  ];
}

// 偽の Gate。mode=deny は「全部 deny」（行を作らない）。mode=pending は approvals の行を作って答えを待つ。
export class FakeGate implements Gate {
  mode: "deny" | "pending" = "deny";
  readonly asks: Ask[] = [];
  readonly ended: string[] = [];
  readonly #ctx: Ctx;
  readonly #db: DatabaseSync;
  readonly #clock: Clock;
  readonly #serverId: string;
  readonly #waiting = new Map<string, { turnId: string; requestId: string; resolve: (a: Answer) => void }>();

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
    this.#db = ctx.db;
    this.#clock = ctx.clock;
    this.#serverId = ctx.serverId;
  }

  judge(): "ask" | "pass" {
    return "pass";
  }

  ask(req: Ask): { pending: boolean; answer: Promise<Answer> } {
    this.asks.push(req);
    if (this.mode === "deny") return { pending: false, answer: Promise.resolve({ requestId: req.requestId, behavior: "deny", message: "偽: 全部 deny" }) };
    const now = this.#clock.now();
    const id = newId("a", now);
    this.#db.prepare(
      `INSERT INTO approvals (id, server_id, session_id, turn_id, request_id, kind, tool, input, summary, rule, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fake', ?, ?)`,
    ).run(id, this.#serverId, req.sessionId, req.turnId, req.requestId, req.kind, req.tool, JSON.stringify(req.input), req.tool, now + 900_000, now);
    const { promise, resolve } = Promise.withResolvers<Answer>();
    this.#waiting.set(id, { turnId: req.turnId, requestId: req.requestId, resolve });
    return { pending: true, answer: promise };
  }

  // 先勝ち（§2）。勝てば true。
  decide(approvalId: string, behavior: "allow" | "deny"): boolean {
    const w = this.#waiting.get(approvalId);
    const r = this.#db.prepare("UPDATE approvals SET status = ?, decided_at = ?, via = 'web' WHERE id = ? AND status = 'pending'")
      .run(behavior === "allow" ? "allowed" : "denied", this.#clock.now(), approvalId);
    if (r.changes === 0 || !w) return false;
    this.#waiting.delete(approvalId);
    w.resolve(behavior === "allow" ? { requestId: w.requestId, behavior } : { requestId: w.requestId, behavior, message: "だめ" });
    return true;
  }

  endTurn(turnId: string): void {
    this.ended.push(turnId);
    // 前の起動で作られた行も、台帳から取り消す
    const rows = this.#db.prepare("UPDATE approvals SET status = 'cancelled', decided_at = ?, via = 'system' WHERE turn_id = ? AND status = 'pending' RETURNING id")
      .all(this.#clock.now(), turnId) as { id: string }[];
    for (const r of rows) this.#ctx.emit({ type: "approval", approvalId: r.id });   // 同じ Ctx で、core のトランザクションの確定後に流れる
    for (const [id, w] of this.#waiting) {
      if (w.turnId !== turnId) continue;
      this.#waiting.delete(id);
      w.resolve({ requestId: w.requestId, behavior: "deny", message: "ターンが終わった" });
    }
  }
}

// 偽の QuotaPolicy。既定は「見ない・塞がない・常に fail」。
export class FakeQuota implements QuotaPolicy {
  blocked: number | null = null;
  onError: { retryDueAt: number } | "fail" = "fail";
  readonly seenEvents: Extract<Event, { type: "quota" }>[] = [];
  seen(_rt: RuntimeId, ev: Extract<Event, { type: "quota" }>): void {
    this.seenEvents.push(ev);
  }
  blockedUntil(): number | null {
    return this.blocked;
  }
  onQuotaError(): { retryDueAt: number } | "fail" {
    return this.onError;
  }
}

// 偽の Scopes。units が生きている物、stopped が止めた物。
export class FakeScopes implements Scopes {
  units: string[] = [];
  readonly stopped: string[] = [];
  async list(prefix: string): Promise<string[]> {
    return this.units.filter((u) => u.startsWith(prefix));
  }
  async stop(unit: string): Promise<void> {
    this.stopped.push(unit);
    this.units = this.units.filter((u) => u !== unit);
  }
}

export type Harness = {
  tmp: TmpDb; db: DatabaseSync; clock: FakeClock; events: BusEvent[];
  inTx: BusEvent[];   // トランザクションの中で届いてしまった出来事（空であるべき）
  serverId: string; bootId: string; runtime: Runtime; gate: FakeGate; quota: FakeQuota; scopes: FakeScopes;
  core: Sessions; project: ProjectRow; home: string;
  addProject(name: string): ProjectRow;
  // 同じ DB で core を起こし直す（前の core は捨てる）。
  reboot(script: FakeScript, opts?: Opts): Promise<Harness>;
  close(): void;
};

type Opts = { runtime?: Runtime; clock?: FakeClock; timezone?: string | null; scopes?: FakeScopes };

function build(tmp: TmpDb, script: FakeScript, opts: Opts, serverId: string): Harness {
  const db = tmp.db;
  const clock = opts.clock ?? createFakeClock(Date.UTC(2026, 11, 15, 7, 40));
  const bus = createBus();
  const events: BusEvent[] = [];
  const inTx: BusEvent[] = [];
  bus.on((e) => {
    events.push(e);
    if (db.isTransaction) inTx.push(e);
  });
  const ctx = createCtx(db, clock, bus, serverId);
  const runtime = opts.runtime ?? new FakeRuntime(script, clock);
  const gate = new FakeGate(ctx);
  const quota = new FakeQuota();
  const scopes = opts.scopes ?? new FakeScopes();
  const bootId = newId("b", clock.now());
  const core = new Sessions({ ctx, bootId, runtimes: [runtime], scopes, gate, quota, timezone: opts.timezone ?? "Asia/Tokyo" });
  const home = join(tmp.dir, "home");
  const places = { home, dataDir: join(tmp.dir, "data"), configDir: join(tmp.dir, "config") };
  const h: Harness = {
    tmp, db, clock, events, inTx, serverId, bootId, runtime, gate, quota, scopes, core, home,
    project: undefined as unknown as ProjectRow,
    addProject(name) {
      const dir = join(tmp.dir, "work", name);
      mkdirSync(dir, { recursive: true });
      return addProject(core.ctx, { name, path: dir, runtime: runtime.id }, places, WEB);
    },
    async reboot(next, more = {}) {
      core.close();
      const h2 = build(tmp, next, { clock, ...more }, serverId);
      h2.project = h.project;
      return h2;
    },
    close() {
      core.close();
      tmp.close();
    },
  };
  return h;
}

export function makeHarness(script: FakeScript, opts: Opts = {}): Harness {
  const tmp = openTmpDb();
  mkdirSync(join(tmp.dir, "home"), { recursive: true });
  const serverId = ensureServer(tmp.db, "test", Date.UTC(2026, 11, 15));
  const h = build(tmp, script, opts, serverId);
  h.project = h.addProject("proj");
  return h;
}

// 条件が満たされるまで、イベントループを回す（本物の時間は待たない。上限つき）。
export async function waitFor(cond: () => boolean, what = "条件"): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`${what} にならない`);
}

export function turnStatus(h: Harness, turnId: string): string {
  return (h.db.prepare("SELECT status FROM turns WHERE id = ?").get(turnId) as { status: string }).status;
}
