// 右腕への報告の配り（docs/design/discord.md §2「終わりの報告」・§2.1 の K16・§5・§6 の 2。D9b）。口を通さず、Server の中で作って右腕の列に積む。
// - 配る出来事: 作業セッションのターンが終わった（done）・誤りで止まった（failed・interrupted）・質問やカードで待っている（承認・質問の pending）・
//   分類器に止められ続けた（承認の rule が classifier の pending）。1 件ずつ（束ねない）
// - 配るセッション: 札で右腕が関わったセッション（grant_uses に行が在る）だけ。CLI だけのセッションは配らない
// - 中身: via=hand の view（hand-view.ts）と同じ絞り（題・状態・digest の伏せた本文と数・承認の id と道具の名前）。秘密を読んだかもしれない
//   ターンは digest の文が決まった文（SECRET_WITHHELD）。データの囲い（<san-report tool=report session=… kind=data> と固定の注意書き）に入れる
// - 続きの札: 終わり（done・failed・interrupted）の報告で、報告したターンが札の送りで始まったターンの時だけ issueFollow で出す（同じプロジェクト・
//   起点から 3 回・報告から 10 分・起点の発言から 24 時間）。札は道具の層だけが持ち、モデルには「続きを送れる・送れない（訳）」の決まった 1 行だけ
// - 鳴らすか（Server が決める）: 誤り・中断 = 鳴らす／終わり = 右腕がそのターンで続きを送らなかった時だけ鳴らす／待っている = 鳴らさない（カードが鳴る）
// - 右腕が落ちている・列が溢れた・1 時間の上限（HAND_EVENT_PER_HOUR）の時は捨てて数だけ残す（上限は知らせを 1 回）
// Bus の聞き手の中では台帳に書かない（setImmediate で後に回す）。
import type { ApprovalRow } from "../approvals/gate.ts";
import { getApproval } from "../approvals/gate.ts";
import { audit } from "../core/audit.ts";
import { endGrant, FOLLOW_USES, issueFollow, type FollowNone } from "../core/grants.ts";
import { handLimitHit, handRoom, handUse } from "../core/hand-limits.ts";
import { getProject, getSession, getTurn, type Ctx, type TurnRow } from "../core/store.ts";
import { dataEnvelope, outletLine } from "../outlet/outlet.ts";
import type { Bus, BusEvent } from "../ports.ts";
import type { HandEvent, HandRelay } from "./hand-relay.ts";
import { handApproval, handTitle, handTurn, SECRET_WITHHELD, secretTurns } from "./hand-view.ts";

export type ReportKind = "done" | "failed" | "interrupted" | "approval" | "question" | "classifier";
const ENDED: Record<string, ReportKind> = { done: "done", failed: "failed", interrupted: "interrupted" };
const SEEN_MAX = 1000;

export const REPORT_HEAD: Record<ReportKind, string> = {
  done: "ターンが終わった",
  failed: "誤りで止まった",
  interrupted: "中断した（Server の上げ直しなど）",
  approval: "承認のカードで待っている",
  question: "質問のカードで待っている",
  classifier: "分類器に止められ続けて、カードで待っている",
};

const FOLLOW_NONE: Record<FollowNone | "waiting", string> = {
  not_grant: "このセッションへの、オーナーの発言から右腕が送ったターンでない",
  used_up: `オーナーの 1 つの発言から送れる続き ${FOLLOW_USES} 回を使い切った`,
  too_old: "起点のオーナーの発言から 24 時間を過ぎた",
  waiting: "カードで待っている報告（答えるのはオーナー）",
};

// 右腕に渡す続きの 1 行（Server の決まった文。札そのものは見せない）
export function followLine(projectName: string, f: { follow_left: number } | { none: FollowNone | "waiting" }): string {
  if ("none" in f) return `[続き] このターンでは続きを送れない（${FOLLOW_NONE[f.none]}）。続きは送れない。要る事があればオーナーに報告する`;
  return `[続き] このターンでは、報告したセッションと同じプロジェクト（${outletLine(projectName, 100).text}）のセッションにだけ、続きを送れる（起点のオーナーの発言から残り ${f.follow_left} 回）。要らなければ送らずに返事だけ書く`;
}

export type ReportSink = Pick<HandRelay, "room" | "drop" | "enqueueEvent">;

export class HandReports {
  readonly #ctx: Ctx;
  readonly #sink: ReportSink;
  readonly #off: () => void;
  readonly #seen = new Set<string>();   // 配った承認（作られた時と決まった時の 2 度来るので 1 度だけ）
  #closed = false;

  constructor(o: { ctx: Ctx; bus: Pick<Bus, "on">; sink: ReportSink }) {
    this.#ctx = o.ctx;
    this.#sink = o.sink;
    this.#off = o.bus.on((e) => this.#on(e));
  }

  close(): void {
    this.#closed = true;
    this.#off();
  }

  #on(e: BusEvent): void {
    if (this.#closed) return;
    if (e.type === "turn.ended" && ENDED[e.status]) {
      const kind = ENDED[e.status]!;
      setImmediate(() => this.#safe(() => this.#turn(e.turnId, e.sessionId, kind)));
    } else if (e.type === "approval") {
      setImmediate(() => this.#safe(() => this.#approval(e.approvalId)));
    }
  }

  #safe(fn: () => void): void {
    if (this.#closed) return;
    try {
      fn();
    } catch (err) {
      // 台帳が閉じた（Server の終わり）などで配れない。数えて先へ（ターンの流れを止めない）
      this.#sink.drop();
      console.error(`http: 右腕への報告を配れない: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 札で右腕が関わったセッションか
  #involved(sessionId: string): boolean {
    return this.#ctx.db.prepare("SELECT 1 FROM grant_uses WHERE session_id = ? LIMIT 1").get(sessionId) !== undefined;
  }

  #turn(turnId: string, sessionId: string, kind: ReportKind): void {
    if (!this.#involved(sessionId)) return;
    const turn = getTurn(this.#ctx.db, turnId);
    if (!turn) return;
    this.#deliver(sessionId, turn, kind, undefined);
  }

  #approval(approvalId: string): void {
    const a = getApproval(this.#ctx, approvalId);
    if (!a || a.status !== "pending" || this.#seen.has(a.id)) return;
    this.#seen.add(a.id);
    if (this.#seen.size > SEEN_MAX) this.#seen.delete(this.#seen.values().next().value!);
    if (!this.#involved(a.session_id)) return;
    const turn = getTurn(this.#ctx.db, a.turn_id);
    if (!turn) return;
    const kind: ReportKind = a.kind === "question" ? "question" : a.rule === "classifier" ? "classifier" : "approval";
    this.#deliver(a.session_id, turn, kind, a);
  }

  #deliver(sessionId: string, turn: TurnRow, kind: ReportKind, a: ApprovalRow | undefined): void {
    const ctx = this.#ctx;
    const actor = { via: "system" };
    if (!this.#sink.room()) {
      this.#sink.drop();
      audit(ctx, actor, "hand.report_drop", sessionId, { kind, reason: "hand_down_or_busy" });
      return;
    }
    if (!handRoom(ctx, "event")) {
      this.#sink.drop();
      handLimitHit(ctx, "event", actor);
      return;
    }
    const s = getSession(ctx.db, sessionId)!;
    const p = getProject(ctx.db, s.project_id)!;
    const waiting = kind === "approval" || kind === "question" || kind === "classifier";
    const follow = waiting ? { none: "waiting" as const } : issueFollow(ctx, turn.id, actor);
    const body = {
      event: kind,
      what: REPORT_HEAD[kind],
      session: { id: s.id, title: secretTurns(ctx, [turn.id]).has(turn.id) ? SECRET_WITHHELD : handTitle(s.title), project: { id: p.id, name: handTitle(p.name) } },
      turn: handTurn(ctx, turn),
      ...(a ? { approval: handApproval(a) } : {}),
    };
    const text = [
      `[出来事=報告 session:${s.id}]`,
      dataEnvelope("report", JSON.stringify(body, null, 1), s.id),
      followLine(p.name, follow),
    ].join("\n");
    const event: HandEvent = {
      sessionId: s.id,
      head: `${p.name} · ${s.title}`,
      mention: kind === "failed" || kind === "interrupted" ? "always" : waiting ? "never" : "unless_follow",
    };
    const grant = "grant" in follow ? follow.grant : null;
    if (!this.#sink.enqueueEvent({ text, grant, event })) {
      if (grant !== null) endGrant(ctx, grant, actor);
      audit(ctx, actor, "hand.report_drop", sessionId, { kind, reason: "hand_down_or_busy" });
      return;
    }
    handUse(ctx, "event");
    audit(ctx, actor, "hand.report", sessionId, { kind, turn: turn.id, follow: grant !== null });
  }
}
