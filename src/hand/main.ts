// 右腕の入口（docs/design/discord.md §1・§2・§2.1・§6。architecture.md §3.3。D9a）。Server・口とは別の user unit
// （self-agent-next-hand.service）で動く。Server とはソケット（via=hand）で話すだけで、Bot のトークンは持たない。
// - 受け取り: Server の A36（長く待つ GET）でオーナーの発言（口が札と一緒に積んだ物。頭に Server の [場所=…]）を受け、列に積む
// - 直列: 1 つずつ右腕の Claude（agent.ts）に流して result を待つ。札はそのターンの間だけ道具の層（tools.ts）が持ち、result（か失敗）で
//   A30 で失効させる。返事は A37 で Server に返す（口が発言の在った場所に Bot の投稿で出す。出口は口が掛ける）
// - 答えられない時（落ちた・枠・上限）は、返事の代わりに印（unavailable）を返す。口が決まった文「右腕は今答えられない」を出す
// - 1 時間のオーナーの発言のターンの数に上限（TURNS_PER_HOUR）。超えた発言はモデルに渡さずに「上限」を返す（報告は数えない）
// - 出来事起点の報告（D9b。Server が積む。kind=event）も同じ列で 1 つずつ。札は Server が出した続きの札（無ければ null）
// - 会話の id は Server の置き場の下のファイル（CONVERSATION_FILE）に持ち、上げ直しで resume する（agent.ts）
// - 止め手: Server が discord_off・peer_broken を返したら止まる（3 / 2）。`san discord off` は unit ごと止める（os/doors.ts）
// 終わり方（終了コード。unit の RestartPreventExitStatus と組）:
//   0 = 止められた（SIGTERM・SIGINT）／1 = 思わぬ誤り・落ち続けた（unit が上げ直す）
//   2 = やり直せない誤り（道具が 8 つでない・右腕の unit と見分けられない・置き場の誤り）／3 = 無効（discord_off）
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, Client, Unreachable } from "../cli/client.ts";
import { resolvePaths } from "../paths.ts";
import { HandAgent, handOptions, type Answer, type Conversation, type QueryFn } from "./agent.ts";
import { HandTools, HandTurns, type ServerApi } from "./tools.ts";

type Env = Record<string, string | undefined>;

export const EXIT = { stopped: 0, retry: 1, fatal: 2, disabled: 3 } as const;
export const POLL_WAIT_MS = 20_000;            // A36 の待ち（Server の上限 25 秒の内）
export const RETRY_BASE_MS = 1_000;            // Server に繋げない時の待ち（倍々・上限 60 秒）
export const RETRY_MAX_MS = 60_000;
export const TURNS_PER_HOUR = 20;              // 1 時間に右腕が答えるターンの上限（設計に数が無いので低めに置いた。D9a）
export const DOWN_MAX = 5;                     // DOWN_WINDOW_MS の内にこれだけ落ちたら終わる（unit が上げ直す。続けば unit の StartLimit で止まる）
export const DOWN_WINDOW_MS = 10 * 60_000;
export const REPLY_TEXT_MAX = 6000;            // 返事の上限（Server の HAND_REPLY_MAX と同じ。超えた分は右腕の側で切る）
export const HAND_DIR = "hand";                // 右腕の cwd（Server の置き場の下の空の専用フォルダ）
const HOUR_MS = 60 * 60_000;

// kind: owner = オーナーの発言・event = 出来事起点の報告（D9b。grant は続きの札か null）
type Message = { id: string; kind?: "owner" | "event"; message_id: string; text: string; grant: string | null };
export const CONVERSATION_FILE = "hand-conversation.json";   // 右腕の会話の id の置き場（Server の置き場の下。右腕の cwd の外。D9b）

// 会話の id の置き場（0600 のファイル。壊れていれば無い物とみる）。{conversation_id?, previous?}。previous は引き継げなかった前の id
// （新しい会話にした時に残す。戻すなら右腕を止めて conversation_id に書き戻す）
const CONV_ID = /^[0-9a-f-]{8,64}$/i;
export function conversationFile(path: string): Conversation {
  const read = (): { conversation_id?: string; previous?: string } => {
    try {
      const v = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return {
        ...(typeof v.conversation_id === "string" && CONV_ID.test(v.conversation_id) ? { conversation_id: v.conversation_id } : {}),
        ...(typeof v.previous === "string" && CONV_ID.test(v.previous) ? { previous: v.previous } : {}),
      };
    } catch {
      return {};
    }
  };
  const write = (v: { conversation_id?: string; previous?: string }): void => {
    try {
      if (v.conversation_id === undefined && v.previous === undefined) rmSync(path, { force: true });
      else writeFileSync(path, JSON.stringify(v), { mode: 0o600 });
    } catch {
      // 書けなくても右腕は動く（次の上げ直しは新しい会話）
    }
  };
  return {
    load: () => read().conversation_id ?? null,
    save(id) {
      const { previous } = read();
      write({ ...(id === null ? {} : { conversation_id: id }), ...(previous ? { previous } : {}) });
    },
    retire(id) {
      write({ previous: id });
    },
  };
}

// 右腕の cwd: Server の置き場の下の空のフォルダ（0700）。中に何か在れば断る（右腕にファイルを読ませる道も作らない）
export function handDir(dataDir: string): string {
  const dir = join(dataDir, HAND_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!statSync(dir).isDirectory()) throw new Error("右腕の置き場がフォルダでない");
  if (readdirSync(dir).length > 0) throw new Error("右腕の置き場が空でない（中の物を消してから上げる）");
  return dir;
}

export type HandOptions = {
  env?: Env;
  log?: (line: string) => void;
  server?: ServerApi;             // テストの台（既定はソケットの Client）
  query?: QueryFn;                // テストの台（既定は SDK の query）
  now?: () => number;
  pollWaitMs?: number;
  retryBaseMs?: number;
  turnTimeoutMs?: number;
  turnsPerHour?: number;
  conversation?: Conversation;    // テストの台（既定は Server の置き場の下のファイル）
};

export type Hand = { done: Promise<number>; stop(): void; readonly tools: HandTools; agent: HandAgent; idle(): Promise<void> };

export async function startHand(o: HandOptions = {}): Promise<Hand> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((l: string) => console.error(l));
  const now = o.now ?? Date.now;
  let cwd: string;
  let socketPath: string;
  let conversation: Conversation;
  try {
    const paths = resolvePaths(env);
    socketPath = paths.socket;
    cwd = handDir(paths.dataDir);
    conversation = o.conversation ?? conversationFile(join(paths.dataDir, CONVERSATION_FILE));
  } catch (e) {
    log(`右腕: 起動できない: ${e instanceof Error ? e.message : String(e)}`);
    const tools = new HandTools({ server: { call: () => Promise.reject(new Error("止まっている")) } });
    return { done: Promise.resolve(EXIT.fatal), stop() {}, tools, agent: new HandAgent({ options: () => ({}) }), idle: () => Promise.resolve() };
  }
  const pollWait = o.pollWaitMs ?? POLL_WAIT_MS;
  const ac = new AbortController();
  const server: ServerApi = o.server ?? new Client({ socketPath });
  // 受け取りの長く待つ GET は止めた時に切る（返事・札の失効は止めた後も送る）
  const pollServer: ServerApi = o.server ?? new Client({ socketPath, timeoutMs: pollWait + 15_000, signal: ac.signal });
  // 道具の組は query ごとに作り直す（ターンの番号と 1 日の数は HandTurns で通す）
  const turnsState = new HandTurns();
  const idleTools = new HandTools({ server, now, turns: turnsState });
  const agent = new HandAgent({
    ...(o.query ? { query: o.query } : {}),
    tools: () => new HandTools({ server, now, turns: turnsState }),
    options: (t) => handOptions({ cwd, mcp: (t ?? idleTools).mcpServer(), env }),
    log,
    conversation,
    // 会話を引き継げなかった時は #右腕 に 1 行（文は Server の決まった物。A39）
    onNote: (note) => void server.call("POST", "/api/hand/notes", { note }).catch((e: unknown) => log(`右腕: 知らせを送れない（${e instanceof Error ? e.message : String(e)}）`)),
    ...(o.turnTimeoutMs ? { turnTimeoutMs: o.turnTimeoutMs } : {}),
  });

  const finished = Promise.withResolvers<number>();
  let stopped = false;
  const finish = (code: number): void => {
    if (stopped) return;
    stopped = true;
    ac.abort();
    agent.stop();
    finished.resolve(code);
  };

  const queue: Message[] = [];
  const turns: number[] = [];
  const downs: number[] = [];
  let working: Promise<void> | null = null;

  const endGrant = async (grant: string | null): Promise<void> => {
    if (grant === null) return;
    try {
      await server.call("POST", "/api/grants/end", { grant });
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) log(`右腕: 札を失効できない（${e instanceof Error ? e.message : String(e)}。期限で切れる）`);
    }
  };
  const reply = async (m: Message, a: Answer | { ok: false; reason: "limit" }): Promise<void> => {
    const said = a.ok ? (a.text.trim() === "" ? "（返事の文が無い）" : a.text) : "";
    const cut = [...said].length > REPLY_TEXT_MAX ? [...said].slice(0, REPLY_TEXT_MAX - 6).join("") + "…［切った］" : said;
    const body = a.ok ? { reply_to: m.message_id, text: cut } : { reply_to: m.message_id, unavailable: a.reason === "refused" ? "down" : a.reason };
    try {
      await server.call("POST", "/api/hand/replies", body);
    } catch (e) {
      log(`右腕: 返事を返せない（${e instanceof Error ? e.message : String(e)}）`);
    }
  };

  // 1 つずつ（前の result を待って次）
  const work = async (): Promise<void> => {
    for (let m = queue.shift(); m && !stopped; m = queue.shift()) {
      // 1 時間のターンの上限はオーナーの発言のターンだけ（報告は Server の 1 時間 12 回で数える。D9b）
      if (m.kind !== "event") {
        const t = now();
        while (turns.length > 0 && turns[0]! <= t - HOUR_MS) turns.shift();
        if (turns.length >= (o.turnsPerHour ?? TURNS_PER_HOUR)) {
          await endGrant(m.grant);
          await reply(m, { ok: false, reason: "limit" });
          continue;
        }
        turns.push(t);
      }
      let a: Answer;
      try {
        a = await agent.ask(m.text, m.grant, m.kind === "event" ? "event" : "owner", m.message_id);
      } catch (e) {
        a = { ok: false, reason: "down", detail: e instanceof Error ? e.message : String(e) };
      }
      await endGrant(m.grant);
      await reply(m, a);
      if (!a.ok && a.reason === "refused") return finish(EXIT.fatal);
      if (!a.ok && a.reason === "down") {
        downs.push(now());
        while (downs.length > 0 && downs[0]! <= now() - DOWN_WINDOW_MS) downs.shift();
        if (downs.length >= DOWN_MAX) {
          log(`右腕: ${DOWN_WINDOW_MS / 60_000} 分に ${DOWN_MAX} 回落ちたので終わる（unit が上げ直す）`);
          return finish(EXIT.retry);
        }
      }
    }
  };
  const kick = (): void => {
    working ??= work().catch((e: unknown) => log(`右腕: 思わぬ誤り: ${e instanceof Error ? e.message : String(e)}`)).finally(() => {
      working = null;
      if (queue.length > 0 && !stopped) kick();
    });
  };

  // 受け取り（A36）。止め手・見分けの誤りは止まる。繋げない間は待って訊き直す
  const poll = async (): Promise<void> => {
    let fails = 0;
    while (!stopped) {
      try {
        const r = await pollServer.call<{ messages: Message[] }>("GET", `/api/hand/messages?wait=${pollWait}`);
        fails = 0;
        if (stopped) {
          // 止めた後に届いた発言は「今答えられない」で返し、札を失効させる（取りこぼさない）
          for (const m of r.messages ?? []) {
            await endGrant(m.grant);
            await reply(m, { ok: false, reason: "down" });
          }
          return;
        }
        for (const m of r.messages ?? []) queue.push(m);
        if (queue.length > 0) kick();
        continue;
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError) {
          if (e.code === "discord_off") {
            log("右腕: Server で止めてある（discord_off）ので終わる。`san discord on` の後に上げる");
            return finish(EXIT.disabled);
          }
          if (["peer_broken", "hand_only", "hand_forbidden", "origin_suspect", "origin_unknown", "via_mismatch"].includes(e.code)) {
            log(`右腕: Server が右腕と認めない（${e.code}）ので終わる`);
            return finish(EXIT.fatal);
          }
        } else if (!(e instanceof Unreachable)) {
          log(`右腕: 思わぬ誤り: ${e instanceof Error ? e.message : String(e)}`);
        }
        const ms = Math.min(RETRY_MAX_MS, (o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(fails++, 30));
        try {
          await delay(ms, undefined, { signal: ac.signal });
        } catch {
          return;
        }
      }
    }
  };
  void poll();
  log("右腕: 受け取りを始めた");

  return {
    done: finished.promise.then(async (code) => {
      // 残った発言には「今答えられない」を返し、札を失効させる
      for (let m = queue.shift(); m; m = queue.shift()) {
        await endGrant(m.grant);
        await reply(m, { ok: false, reason: "down" });
      }
      return code;
    }),
    stop: () => finish(EXIT.stopped),
    get tools() {
      return agent.tools ?? idleTools;
    },
    agent,
    idle: async () => {
      while (working) await working;
    },
  };
}

async function main(): Promise<void> {
  let hand: Hand | null = null;
  let stopping = false;
  const stop = (): void => {
    stopping = true;
    hand?.stop();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    hand = await startHand();
  } catch (e) {
    console.error(`右腕: 思わぬ誤り: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(EXIT.retry);
  }
  if (stopping) hand.stop();
  process.exit(await hand.done);
}

if (import.meta.main) await main();
