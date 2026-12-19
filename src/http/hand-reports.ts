// 右腕への報告の配り（docs/design/discord.md §2「終わりの報告」・§2.1 の K16・§5・§6 の 2。D9b）。口を通さず、Server の中で作って右腕の列に積む。
// - 配る出来事: 札の送り（オーナーの札か続きの札）で始まったターン（followOrigin が引けるターン）の終わり（done）・誤りで止まった（failed・interrupted。
//   分類器に止められ続けてターンが止まった時も failed）。1 件ずつ（束ねない）。CLI で直に送ったターンは配らない
// - 承認・質問の待ちは配らない（カードが #右腕 に出て鳴る。右腕は承認できない。PR #93 のレビューの設計の決め）
// - 中身: via=hand の view（hand-view.ts）と同じ絞り（題・状態・digest の伏せた本文と数）。秘密を読んだかもしれないターンは digest の文と題が
//   決まった文（SECRET_WITHHELD）。データの囲い（<san-report tool=report session=… kind=data> と固定の注意書き）に入れる
// - 続きの札: issueFollow で出す（同じプロジェクト・起点から 3 回・報告から 10 分・起点の発言から 24 時間）。札は道具の層だけが持ち、
//   モデルには「続きを送れる・送れない（訳）」の決まった 1 行だけ
// - 鳴らすか（Server が決める。表は src/core/ring.ts）: 終わり = 右腕がそのターンで続きを送らなかった時だけ鳴らす／誤り・中断 = 報告の返事は
//   鳴らさない（同じ出来事は口が #右腕 に出す 1 行が鳴らす。2 か所で鳴らさない。D11）
// - 右腕が落ちている・列が溢れた・1 時間の上限（HAND_EVENT_PER_HOUR）の時は捨てて数だけ残す（上限は知らせを 1 時間に 1 回）
// Bus の聞き手の中では台帳に書かない（setImmediate で後に回す）。
import { audit } from "../core/audit.ts";
import { endGrant, followOrigin, FOLLOW_USES, issueFollow, type FollowNone } from "../core/grants.ts";
import { handLimitHit, handRoom, handUse } from "../core/hand-limits.ts";
import { getProject, getSession, getTurn, type Ctx, type TurnRow } from "../core/store.ts";
import { dataEnvelope, outletLine } from "../outlet/outlet.ts";
import type { Bus, BusEvent } from "../ports.ts";
import type { HandEvent, HandRelay } from "./hand-relay.ts";
import { handTitle, handTurn, SECRET_WITHHELD, secretTurns } from "./hand-view.ts";

export type ReportKind = "done" | "failed" | "interrupted";
const ENDED: Record<string, ReportKind> = { done: "done", failed: "failed", interrupted: "interrupted" };

export const REPORT_HEAD: Record<ReportKind, string> = {
  done: "ターンが終わった",
  failed: "誤りで止まった",
  interrupted: "中断した（Server の上げ直しなど）",
};

const FOLLOW_NONE: Record<FollowNone, string> = {
  not_grant: "このセッションへの、オーナーの発言から右腕が送ったターンでない",
  used_up: `オーナーの 1 つの発言から送れる続き ${FOLLOW_USES} 回を使い切った`,
  too_old: "起点のオーナーの発言から 24 時間を過ぎた",
};

// 右腕に渡す続きの 1 行（Server の決まった文。札そのものは見せない）
export function followLine(projectName: string, f: { follow_left: number } | { none: FollowNone }): string {
  if ("none" in f) return `[続き] このターンでは続きを送れない（${FOLLOW_NONE[f.none]}）。続きは送れない。要る事があればオーナーに報告する`;
  return `[続き] このターンでは、報告したセッションと同じプロジェクト（${outletLine(projectName, 100).text}）のセッションにだけ、続きを送れる（起点のオーナーの発言から残り ${f.follow_left} 回）。要らなければ送らずに返事だけ書く`;
}

export type ReportSink = Pick<HandRelay, "room" | "drop" | "enqueueEvent">;

export class HandReports {
  readonly #ctx: Ctx;
  readonly #sink: ReportSink;
  readonly #off: () => void;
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

  // 札の送りで始まったターン（followOrigin が引ける）の出来事だけ配る
  #turn(turnId: string, sessionId: string, kind: ReportKind): void {
    if (followOrigin(this.#ctx, turnId) === null) return;
    const turn = getTurn(this.#ctx.db, turnId);
    if (!turn) return;
    this.#deliver(sessionId, turn, kind);
  }

  #deliver(sessionId: string, turn: TurnRow, kind: ReportKind): void {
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
    const follow = issueFollow(ctx, turn.id, actor);
    const body = {
      event: kind,
      what: REPORT_HEAD[kind],
      session: { id: s.id, title: secretTurns(ctx, [turn.id]).has(turn.id) ? SECRET_WITHHELD : handTitle(s.title), project: { id: p.id, name: handTitle(p.name) } },
      turn: handTurn(ctx, turn),
    };
    const text = [
      `[出来事=報告 session:${s.id}]`,
      dataEnvelope("report", JSON.stringify(body, null, 1), s.id),
      followLine(p.name, follow),
    ].join("\n");
    const event: HandEvent = {
      sessionId: s.id,
      head: `${p.name} · ${s.title}`,
      ring: `report_${kind}`,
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
