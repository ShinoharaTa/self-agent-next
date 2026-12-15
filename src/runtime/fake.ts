// 偽の基盤（docs/design/m1-core.md §3.3）。台本どおりに、正規化した後の Event を返す。
// ネットワークもサインインも使わない。sleep は渡された Clock（テストでは偽の時計）で待つ。
import type { Clock } from "../ports.ts";
import type { Answer, Effort, Event, Probe, Runtime, TurnSpec } from "./types.ts";

export type FakeStep =
  | { emit: Event }
  | { waitAnswer: string; allow: FakeStep[]; deny: FakeStep[] }   // requestId の答えを待って枝を選ぶ
  | { sleep: number }                                            // 偽の時計で ms 進むまで待つ
  | { hang: true }                                               // cancel されるまで止まる（cancel で error(kind=stopped)）
  | { throw: string };                                           // 反復が投げる（途中で落ちる）
export type FakeScript = { probe?: Probe; fingerprint?: string; turns: FakeStep[][] };  // n 回目の run が turns[n] を使う。足りなければ最後を繰り返す

// 1 ターンの間の、答えと取り消しの受け口。
type TurnState = {
  answers: Map<string, Answer>;
  cancelled: boolean;
  wake: (() => void) | null;   // 待っている所を起こす（答えが来た・取り消された）
};

const STOPPED = Symbol("stopped");

export class FakeRuntime implements Runtime {
  readonly id = "fake" as const;
  readonly caps = { perCallApproval: true, quotaResetTime: true };
  readonly specs: TurnSpec[] = [];   // run に渡された TurnSpec（呼ばれた順）
  readonly #script: FakeScript;
  readonly #clock: Clock;
  readonly #turns = new Map<string, TurnState>();

  constructor(script: FakeScript, clock: Clock) {
    this.#script = script;
    this.#clock = clock;
  }

  async probe(): Promise<Probe> {
    return this.#script.probe ?? { signedIn: true, expiresAt: null };
  }

  fingerprint(_spec: { model: string | null; effort: Effort | null }): string {
    return this.#script.fingerprint ?? "fake";
  }

  run(spec: TurnSpec): AsyncIterable<Event> {
    const turns = this.#script.turns;
    const steps = turns[Math.min(this.specs.length, turns.length - 1)] ?? [];
    this.specs.push(spec);
    const state: TurnState = { answers: new Map(), cancelled: false, wake: null };
    this.#turns.set(spec.turnId, state);
    return this.#play(spec.turnId, steps, state);
  }

  answer(turnId: string, answer: Answer): void {
    const state = this.#turns.get(turnId);
    if (!state) return;
    state.answers.set(answer.requestId, answer);
    state.wake?.();
  }

  async cancel(turnId: string): Promise<void> {
    const state = this.#turns.get(turnId);
    if (!state) return;
    state.cancelled = true;
    state.wake?.();
  }

  async *#play(turnId: string, steps: FakeStep[], state: TurnState): AsyncGenerator<Event> {
    try {
      if ((yield* this.#steps(steps, state)) === STOPPED) {
        yield { type: "error", kind: "stopped", message: "cancelled", raw: null };
      }
    } finally {
      this.#turns.delete(turnId);
    }
  }

  // 取り消されたら STOPPED を返す。
  async *#steps(steps: FakeStep[], state: TurnState): AsyncGenerator<Event, typeof STOPPED | void> {
    for (const step of steps) {
      if (state.cancelled) return STOPPED;
      if ("emit" in step) {
        yield step.emit;
      } else if ("waitAnswer" in step) {
        const id = step.waitAnswer;
        await this.#wait(state, () => state.answers.has(id));
        if (state.cancelled) return STOPPED;
        const branch = state.answers.get(id)!.behavior === "allow" ? step.allow : step.deny;
        if ((yield* this.#steps(branch, state)) === STOPPED) return STOPPED;
      } else if ("sleep" in step) {
        let done = false;
        const clear = this.#clock.setTimeout(() => { done = true; state.wake?.(); }, step.sleep);
        await this.#wait(state, () => done);
        clear();
      } else if ("hang" in step) {
        await this.#wait(state, () => false);
      } else {
        throw new Error(step.throw);
      }
    }
    if (state.cancelled) return STOPPED;
  }

  // ready() が true になるか、取り消されるまで待つ。
  async #wait(state: TurnState, ready: () => boolean): Promise<void> {
    while (!ready() && !state.cancelled) {
      await new Promise<void>((resolve) => { state.wake = resolve; });
      state.wake = null;
    }
  }
}
