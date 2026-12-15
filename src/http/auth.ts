// 認証（docs/design/m1-core.md §4.1・§7）。段 1 = Tailscale のヘッダ、段 2 = 段 1 + 端末の Cookie。ソケットは繋げた時点で段 2。
// 端末の Cookie は合言葉（SSH 先で san device pair が出す）を 1 回使って受け取る。最初の訪問で黙って出さない。
// ヘッダの値・合言葉・Cookie の値は、ログにも audit にも DB にも書かない（DB には Cookie の SHA-256 だけ）。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { audit, type Actor } from "../core/audit.ts";
import { CoreError, type Ctx } from "../core/store.ts";
import { newId } from "../lib/id.ts";
import type { Clock } from "../ports.ts";

export const OWNER_HEADER = "tailscale-user-login";
// 基盤の子の印（§5.5 の 5）。子は SAN_TURN を持つので、CLI はこのヘッダに載せる。設計に名前が無いので此処で決める
export const TURN_HEADER = "x-san-turn";
export const COOKIE = "san_device";
export const COOKIE_MAX_AGE_S = 34_560_000;   // 400 日
export const PAIR_TTL_MS = 10 * 60_000;
export const PAIR_MAX_MISSES = 5;
const SEEN_EVERY_MS = 60 * 60_000;           // last_seen_at は 1 時間に 1 回だけ更新

export type Device = { id: string; label: string };

// 段 1: 設定の owner_login と大文字小文字を無視して比べる。設定が空なら誰も通さない。
export function ownerOk(header: string | string[] | undefined, ownerLogin: string): boolean {
  if (ownerLogin === "" || typeof header !== "string" || header === "") return false;
  const a = Buffer.from(header.toLowerCase());
  const b = Buffer.from(ownerLogin.toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

// Host と Origin に許す値。public_origin（在れば）と、直に繋ぐ 127.0.0.1:<port>。
export type Origins = { hosts: string[]; origins: string[] };

export function allowedOrigins(publicOrigin: string, port: number): Origins {
  const hosts = [`127.0.0.1:${port}`];
  const origins = [`http://127.0.0.1:${port}`];
  if (publicOrigin !== "") {
    const u = new URL(publicOrigin);
    hosts.push(u.host.toLowerCase());
    origins.push(u.origin.toLowerCase());
  }
  return { hosts, origins };
}

export function hostOk(host: string | undefined, o: Origins): boolean {
  return typeof host === "string" && o.hosts.includes(host.toLowerCase());
}

export function originOk(origin: string | undefined, o: Origins): boolean {
  return typeof origin === "string" && o.origins.includes(origin.toLowerCase());
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !out.has(k)) out.set(k, part.slice(i + 1).trim());
  }
  return out;
}

export function deviceCookie(token: string): string {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}`;
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

// 合言葉。メモリにだけ持つ。1 回きり・10 分・誤りが 5 回で捨てる・同時に生きているのは 1 つ。
export class Pairing {
  readonly #clock: Clock;
  #live: { code: string; expiresAt: number; misses: number } | null = null;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  // 出し直すと前の物は無効。
  issue(): { code: string; expiresAt: number } {
    const code = randomBytes(16).toString("base64url");
    const expiresAt = this.#clock.now() + PAIR_TTL_MS;
    this.#live = { code, expiresAt, misses: 0 };
    return { code, expiresAt };
  }

  // 合えば true（使ったら捨てる）。違えば誤りを数え、5 回で捨てる。切れていれば捨てる。
  consume(code: string): boolean {
    const live = this.#live;
    if (!live) return false;
    if (this.#clock.now() >= live.expiresAt) {
      this.#live = null;
      return false;
    }
    const a = Buffer.from(code);
    const b = Buffer.from(live.code);
    if (a.length === b.length && timingSafeEqual(a, b)) {
      this.#live = null;
      return true;
    }
    if (++live.misses >= PAIR_MAX_MISSES) this.#live = null;
    return false;
  }
}

type DeviceRow = { id: string; token_hash: string; label: string; created_at: number; last_seen_at: number | null; revoked_at: number | null };

// 端末の台帳（devices）。DB には Cookie の値の SHA-256 の 16 進だけを置く。
export class Devices {
  readonly #ctx: Ctx;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
  }

  // Cookie の値から端末を引く。失効・無い → null。
  authenticate(token: string | undefined): Device | null {
    if (!token) return null;
    const hash = sha256(token);
    const row = this.#ctx.db.prepare("SELECT * FROM devices WHERE token_hash = ? AND revoked_at IS NULL").get(hash) as DeviceRow | undefined;
    if (!row || !timingSafeEqual(Buffer.from(row.token_hash), Buffer.from(hash))) return null;
    const now = this.#ctx.clock.now();
    if (row.last_seen_at === null || now - row.last_seen_at >= SEEN_EVERY_MS) {
      this.#ctx.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, row.id);
    }
    return { id: row.id, label: row.label };
  }

  // 組にする。Cookie に入れる値（平文）を返す。平文はここから外の DB・ログに残さない。
  create(label: string, actor: Actor): { id: string; token: string } {
    const now = this.#ctx.clock.now();
    const id = newId("d", now);
    const token = randomBytes(32).toString("base64url");
    this.#ctx.tx(() => {
      this.#ctx.db.prepare("INSERT INTO devices (id, token_hash, label, created_at) VALUES (?, ?, ?, ?)").run(id, sha256(token), label, now);
      audit(this.#ctx, { ...actor, deviceId: id }, "device.pair", id, { label });
    });
    return { id, token };
  }

  list(current: string | null): { id: string; label: string; created_at: number; last_seen_at: number | null; current: boolean }[] {
    const rows = this.#ctx.db.prepare("SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY created_at, rowid").all() as DeviceRow[];
    return rows.map((r) => ({ id: r.id, label: r.label, created_at: r.created_at, last_seen_at: r.last_seen_at, current: r.id === current }));
  }

  // 失効。無い・失効済み → 404。
  revoke(id: string, actor: Actor): void {
    this.#ctx.tx(() => {
      const r = this.#ctx.db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.#ctx.clock.now(), id);
      if (r.changes === 0) throw new CoreError(404, "not_found", "端末が無い");
      audit(this.#ctx, actor, "device.revoke", id);
    });
  }
}
