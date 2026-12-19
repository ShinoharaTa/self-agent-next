// /san の slash command（docs/design/discord.md §1.1・§2「右腕を通さない道」・§3.2 の (3)・§8.1・§8 の D11）。
// - 登録: 口が起動の時（最初の READY）に、設定の guild の command として 1 つ（/san）。global にしない。今の物を読み、違う時だけ POST で
//   置き換える（2 回目は差分なし = 送らない。同じ application のほかの command には触らない）。applications.commands の scope が無い・
//   権限が無い（403）時は、ログに 1 行出して command なしで続ける（deploy/install.md §10）
// - 受ける: 押した人がオーナー（設定の owner_user_id）・Bot でない・設定の guild・口の置き場（#右腕・プロジェクトの channel・スレッド）だけ。
//   DM・別の guild・ほかの channel・ほかの人は、押した人にだけ見える定型文で断る（3 秒の内）。決め手は Server の照合（A10・A13・A14 の via=discord は
//   actor_user_id と interaction_id を Server が見る）
// - 応え: 受けたら 3 秒の内に「考え中」（type 5・ephemeral）を返し、結果は元の応答を書き換える（押した本人にだけ見える。設計の決め: 全部 ephemeral）
// - 道: new・send・stop は右腕を通さず Server に直に（A10・A13・A14。turn の via は discord = 頼んだ人「オーナー（Discord）」・本文はオーナーの原文のまま）。
//   inbox・status は A4・A3 を読むだけ。full は A40（秘密を読んだかもしれないターンは本文が来ない → CLI の san read を案内）
// - 名前（プロジェクト・題・知らせの本文）と全文は出口の関数（src/outlet）を通す。全文は 2000 字（UTF-16）ずつ FULL_POSTS_MAX 通まで、残りは CLI
// - autocomplete: プロジェクトは A6、セッションは A9（今いるスレッドのセッション・channel のプロジェクトを先に）。名前は 1 行の出口を通す。オーナーでなければ空
import { ApiError } from "../cli/client.ts";
import { outlet, outletLine } from "../outlet/outlet.ts";
import { placeOf, splitPosts, type Place } from "./hand.ts";
import type { Places } from "./places.ts";
import type { ServerApi } from "./progress.ts";
import { DiscordHttpError, type Rest } from "./rest.ts";
import type { PortStore } from "./store.ts";
import {
  CallbackType, CommandOptionType, InteractionType, MessageFlag,
  type ApplicationCommand, type AutocompleteChoice, type CommandOption, type Interaction, type InteractionOption, type MessageBody, type Snowflake,
} from "./types.ts";

export const COMMAND_NAME = "san";
export const TEXT_MAX = 6000;            // 頼む文（Discord の command の文字列の欄の上限。Server も via=discord の A10・A13 で同じ数で断る）
export const CHOICES_MAX = 25;           // autocomplete の候補（Discord の上限）
export const CHOICE_NAME_MAX = 100;      // 候補の名前（Discord の上限）
export const FULL_POSTS_MAX = 5;         // 全文の通の上限（設計に数が無いので 5 通 = 約 1 万字。残りは CLI）
export const LIST_MAX = 15;              // inbox の行の上限
const NAME_MAX = 60;

const str = (name: string, description: string, o: Partial<CommandOption> = {}): CommandOption =>
  ({ type: CommandOptionType.String, name, description, ...o });
const sub = (name: string, description: string, options: CommandOption[] = []): CommandOption =>
  ({ type: CommandOptionType.SubCommand, name, description, ...(options.length > 0 ? { options } : {}) });
const SESSION = str("session", "セッション", { required: true, autocomplete: true });

// 口が登録する command（guild の物 1 つ）。contexts: [0]・dm_permission: false = サーバーの中だけ（DM では出さない）。
// default_member_permissions: "0" = 既定で管理者にだけ見える（オーナーは guild の持ち主の想定。見えても押した人の検査は口と Server が今のまま）
export const COMMAND: ApplicationCommand = {
  type: 1, name: COMMAND_NAME, description: "san（右腕を通さない直の道）", contexts: [0], dm_permission: false, default_member_permissions: "0",
  options: [
    sub("new", "プロジェクトにセッションを起こして頼む", [str("project", "プロジェクト", { required: true, autocomplete: true }), str("text", "頼む文", { required: true, max_length: TEXT_MAX })]),
    sub("send", "セッションに続きを送る", [SESSION, str("text", "送る文", { required: true, max_length: TEXT_MAX })]),
    sub("stop", "セッションを止める", [SESSION]),
    sub("inbox", "あなたの番の一覧"),
    sub("status", "Server の状態"),
    sub("full", "ターンの全文（あなたにだけ見える）", [SESSION, str("turn", "ターンの id（省くと最後のターン）", { max_length: 64 })]),
  ],
};

export const SAY = {
  notOwner: "/san を使えるのはオーナーだけです",
  notHere: "/san は san の置き場（#右腕・プロジェクトの channel・スレッド）でだけ使えます",
  notReady: "今は受けられません。CLI で",
  unknown: "知らない命令です",
  noProject: "プロジェクトが見つかりません（候補から選んでください）",
  noSession: "セッションが見つかりません（候補から選んでください）",
  withheld: "このターンは秘密の置き場を読んだかもしれないので、Discord には出しません。CLI の san read で見てください",
  empty: "（このターンの返事の本文は無い）",
  serverDown: "Server に届きませんでした。CLI で",
  tooLong: `文は ${TEXT_MAX} 字までです。長い物は CLI で`,
} as const;

// 比べる形（Discord が足す欄は見ない。省いた真偽は false）
function shape(o: CommandOption): unknown {
  return {
    type: o.type, name: o.name, description: o.description, required: o.required === true, autocomplete: o.autocomplete === true,
    min_length: o.min_length ?? null, max_length: o.max_length ?? null, options: (o.options ?? []).map(shape),
  };
}
export function sameCommand(a: ApplicationCommand, b: ApplicationCommand): boolean {
  const norm = (c: ApplicationCommand): unknown => ({
    type: c.type ?? 1, name: c.name, description: c.description, contexts: c.contexts ?? null,
    default_member_permissions: c.default_member_permissions ?? null, dm_permission: c.dm_permission ?? true, options: (c.options ?? []).map(shape),
  });
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

export type CommandsRest = Pick<Rest, "guildCommands" | "createGuildCommand" | "interactionCallback" | "editOriginal" | "followup">;

export type CommandsOptions = {
  server: ServerApi;
  rest: CommandsRest;
  store: PortStore;
  places: Pick<Places, "hand">;
  guildId: Snowflake;
  ownerId: Snowflake;
  token: string;
  log: (line: string) => void;
};

type ProjectItem = { id: string; name: string };
type SessionItem = { id: string; title: string; project: { id: string; name: string }; display?: string };

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Commands {
  readonly #o: CommandsOptions;
  #stopped = false;

  constructor(o: CommandsOptions) {
    this.#o = o;
  }

  stop(): void {
    this.#stopped = true;
  }

  // 起動の時に 1 回: 今の command と同じなら送らない。登録したら "registered"・同じなら "same"・できなければ "failed"
  async register(applicationId: Snowflake): Promise<"registered" | "same" | "failed"> {
    const { rest, guildId, log } = this.#o;
    try {
      const now = await rest.guildCommands(applicationId, guildId);
      const mine = now.find((c) => c.name === COMMAND_NAME);
      if (mine && sameCommand(mine, COMMAND)) return "same";
      await rest.createGuildCommand(applicationId, guildId, COMMAND);
      log("Discord の口: /san を設定の guild に登録した");
      return "registered";
    } catch (e) {
      if (e instanceof DiscordHttpError && (e.status === 403 || e.code === 50001)) {
        log("Discord の口: /san を登録できない（applications.commands の scope か権限が無い。deploy/install.md §10 で Bot を招き直す）。/san なしで続ける");
      } else {
        log(`Discord の口: /san を登録できない（${why(e)}）。/san なしで続ける`);
      }
      return "failed";
    }
  }

  // 押した人・場所の検査（同期）。受けない時は断りの文
  check(i: Interaction): { place: Place } | string {
    const { guildId, ownerId } = this.#o;
    const user = i.member?.user ?? i.user;
    if (i.guild_id === undefined || i.guild_id !== guildId) return SAY.notHere;   // DM・別の guild
    if (!user || user.id !== ownerId || user.bot === true) return SAY.notOwner;
    const place = i.channel_id === undefined ? null : placeOf(this.#o, i.channel_id);
    if (!place) return SAY.notHere;
    if (i.data?.name !== COMMAND_NAME) return SAY.unknown;
    return { place };
  }

  // INTERACTION_CREATE の type 2（command）と type 4（autocomplete）
  async onInteraction(i: Interaction): Promise<void> {
    if (i.type === InteractionType.Autocomplete) return this.#autocomplete(i);
    if (i.type !== InteractionType.ApplicationCommand) return;
    if (this.#stopped) return void await this.#respond(i, { type: CallbackType.ChannelMessageWithSource, data: body(SAY.notReady) });
    const c = this.check(i);
    if (typeof c === "string") return void await this.#respond(i, { type: CallbackType.ChannelMessageWithSource, data: body(c) });
    // 3 秒の内に「考え中」（押した本人にだけ）。中身は後で元の応答を書き換える
    if (!await this.#respond(i, { type: CallbackType.DeferredChannelMessageWithSource, data: { flags: MessageFlag.Ephemeral } })) return;
    const { name, options } = subOf(i);
    let parts: string[];
    try {
      parts = await this.#run(i, name, options, c.place);
    } catch (e) {
      parts = [e instanceof ApiError ? `Server が断りました（${e.code}）: ${e.message}` : SAY.serverDown];
      if (!(e instanceof ApiError)) this.#o.log(`Discord の口: /san ${name} を Server に届けられない（${why(e)}）`);
    }
    await this.#reply(i, parts);
  }

  async #run(i: Interaction, name: string, opts: Map<string, string>, place: Place): Promise<string[]> {
    const { server } = this.#o;
    const proof = { actor_user_id: (i.member?.user ?? i.user)!.id, interaction_id: i.id };
    if ((name === "new" || name === "send") && (opts.get("text") ?? "").length > TEXT_MAX) return [SAY.tooLong];
    switch (name) {
      case "new": {
        const p = await this.#project(opts.get("project") ?? "");
        if (!p) return [SAY.noProject];
        const r = await server.call<{ session: SessionItem }>("POST", "/api/sessions", { project_id: p.id, text: opts.get("text") ?? "", ...proof });
        return [`起こしました: ${this.#name(p.name)} · ${this.#name(r.session.title)}（進み具合はプロジェクトの channel のスレッドに出ます）`];
      }
      case "send": {
        const s = await this.#session(opts.get("session") ?? "", place);
        if (!s) return [SAY.noSession];
        await server.call("POST", `/api/sessions/${encodeURIComponent(s.id)}/messages`, { text: opts.get("text") ?? "", ...proof });
        return [`送りました: ${this.#name(s.project.name)} · ${this.#name(s.title)}${this.#link(s.id)}`];
      }
      case "stop": {
        const s = await this.#session(opts.get("session") ?? "", place);
        if (!s) return [SAY.noSession];
        await server.call("POST", `/api/sessions/${encodeURIComponent(s.id)}/stop`, proof);
        return [`止めました: ${this.#name(s.project.name)} · ${this.#name(s.title)}${this.#link(s.id)}`];
      }
      case "inbox": return [await this.#inbox()];
      case "status": return [await this.#status()];
      case "full": {
        const s = await this.#session(opts.get("session") ?? "", place);
        if (!s) return [SAY.noSession];
        const turn = opts.get("turn");
        const r = await server.call<{ turn_id: string; withheld?: string; text?: string; chars?: number }>(
          "GET", `/api/sessions/${encodeURIComponent(s.id)}/full${turn ? `?turn=${encodeURIComponent(turn)}` : ""}`);
        if (r.withheld !== undefined) return [SAY.withheld];
        const text = r.text ?? "";
        if (text.trim() === "") return [SAY.empty];
        const out = outlet(text, { max: Number.MAX_SAFE_INTEGER, secrets: [this.#o.token] }).text;
        const parts = splitPosts(out, 2000, FULL_POSTS_MAX);
        const cut = parts.length === FULL_POSTS_MAX && parts.at(-1)!.endsWith("…［切った］");
        if (cut) parts.push(`（全 ${r.chars ?? [...text].length} 字のうち頭だけ。続きは CLI の san read）`);
        return parts;
      }
      default: return [SAY.unknown];
    }
  }

  #name(s: string): string {
    return outletLine(s, NAME_MAX).text.replace(/·/g, "･");
  }

  #link(sessionId: string): string {
    const th = this.#o.store.thread(sessionId);
    return th ? ` → <#${th.threadId}>` : "";
  }

  async #projects(): Promise<ProjectItem[]> {
    return this.#o.server.call<ProjectItem[]>("GET", "/api/projects");
  }

  async #sessions(): Promise<SessionItem[]> {
    return this.#o.server.call<SessionItem[]>("GET", "/api/sessions");
  }

  // 候補の値（id）か、名前がちょうど同じ物
  async #project(v: string): Promise<ProjectItem | null> {
    const all = await this.#projects();
    return all.find((p) => p.id === v) ?? all.find((p) => p.name === v) ?? null;
  }

  async #session(v: string, place: Place): Promise<SessionItem | null> {
    const all = await this.#sessions();
    const want = v === "" && place.kind === "session" ? place.sessionId : v;
    return all.find((s) => s.id === want) ?? null;
  }

  async #inbox(): Promise<string> {
    type N = { kind: string; body: string; session: SessionItem | null; approval?: { tool?: string } };
    const r = await this.#o.server.call<{ waiting: N[]; info: N[] }>("GET", "/api/inbox");
    const WORD: Record<string, string> = { approval: "承認待ち", question: "質問", failed: "誤りで止まった", interrupted: "中断した", done: "終わった", pin: "PIN", hand: "右腕の上限", signin_expiry: "サインインの期限" };
    const SHOW_BODY = new Set(["pin", "hand", "signin_expiry"]);   // Server が作った決まった文だけ本文を出す
    const all = [...r.waiting, ...r.info];
    if (all.length === 0) return "あなたの番: 無し";
    const lines = all.slice(0, LIST_MAX).map((n) => {
      const where = n.session ? `${this.#name(n.session.project.name)} · ${this.#name(n.session.title)}` : "";
      const tool = n.approval?.tool ? `（${outletLine(n.approval.tool, 40).text}）` : "";
      const text = SHOW_BODY.has(n.kind) ? outletLine(n.body, 150).text : "";
      return `- ${WORD[n.kind] ?? n.kind}${tool}${[where, text].filter((x) => x !== "").map((x) => ` · ${x}`).join("")}${n.session ? this.#link(n.session.id) : ""}`;
    });
    const rest = all.length - lines.length;
    return [`あなたの番（待ち ${r.waiting.length} · 知らせ ${r.info.length}）`, ...lines, ...(rest > 0 ? [`ほか ${rest} 件は CLI の san inbox で`] : [])].join("\n");
  }

  async #status(): Promise<string> {
    const s = await this.#o.server.call<{
      server?: { name?: string; version?: string }; permission_mode?: string; discord?: { enabled?: boolean };
      hand?: { alive?: boolean; reports_dropped?: number }; counts?: Record<string, number>;
      quotas?: { runtime: string; window: string; status: string }[]; signin?: { runtime?: string; status?: string }[];
    }>("GET", "/api/status");
    const c = s.counts ?? {};
    const quotas = (s.quotas ?? []).filter((q) => q.status !== "ok").map((q) => `${outletLine(q.runtime, 20).text}/${outletLine(q.window, 20).text} ${outletLine(q.status, 20).text}`);
    return [
      `Server: ${this.#name(s.server?.name ?? "?")} · 版 ${outletLine(s.server?.version ?? "?", 20).text} · 承認の形 ${outletLine(s.permission_mode ?? "?", 10).text}`,
      `右腕: ${s.hand?.alive === true ? "受け取りに来ている" : "来ていない"}（捨てた報告 ${s.hand?.reports_dropped ?? 0}）`,
      `あなたの番 ${c.inbox ?? 0} · 動いている ${c.running ?? 0} · 順番待ち ${c.queued ?? 0} · 枠待ち ${c.quota_wait ?? 0}`,
      `枠: ${quotas.length === 0 ? "上限に当たっている物は無い" : quotas.join(" · ")}`,
    ].join("\n");
  }

  // autocomplete: 打っている欄（focused）の候補。オーナーでない・置き場でない時は空
  async #autocomplete(i: Interaction): Promise<void> {
    let choices: AutocompleteChoice[] = [];
    const c = this.#stopped ? SAY.notReady : this.check(i);
    if (typeof c !== "string") {
      const focused = focusedOf(i);
      const typed = (focused?.value === undefined ? "" : String(focused.value)).toLowerCase();
      try {
        if (focused?.name === "project") {
          const here = c.place.kind === "hand" ? null : c.place.projectId;
          choices = (await this.#projects())
            .sort((a, b) => Number(b.id === here) - Number(a.id === here))
            .filter((p) => typed === "" || p.name.toLowerCase().includes(typed) || p.id === typed)
            .map((p) => ({ name: outletLine(p.name, CHOICE_NAME_MAX).text || p.id, value: p.id }));
        } else if (focused?.name === "session") {
          const hereS = c.place.kind === "session" ? c.place.sessionId : null;
          const hereP = c.place.kind === "hand" ? null : c.place.projectId;
          choices = (await this.#sessions())
            .sort((a, b) => Number(b.id === hereS) - Number(a.id === hereS) || Number(b.project.id === hereP) - Number(a.project.id === hereP))
            .filter((s) => typed === "" || s.title.toLowerCase().includes(typed) || s.project.name.toLowerCase().includes(typed) || s.id === typed)
            .map((s) => ({ name: outletLine(`${s.project.name} · ${s.title}`, CHOICE_NAME_MAX).text || s.id, value: s.id }));
        }
      } catch (e) {
        this.#o.log(`Discord の口: /san の候補を引けない（${why(e)}）`);
      }
    }
    await this.#respond(i, { type: CallbackType.AutocompleteResult, data: { choices: choices.slice(0, CHOICES_MAX) } });
  }

  async #respond(i: Interaction, b: Parameters<Rest["interactionCallback"]>[2]): Promise<boolean> {
    try {
      await this.#o.rest.interactionCallback(i.id, i.token, b);
      return true;
    } catch (e) {
      this.#o.log(`Discord の口: /san に応えられない（${why(e)}）`);
      return false;
    }
  }

  // 元の応答（考え中）を 1 通目に書き換え、2 通目からは followup（どれも押した本人にだけ）
  async #reply(i: Interaction, parts: string[]): Promise<void> {
    const { rest } = this.#o;
    for (const [k, p] of parts.entries()) {
      try {
        if (k === 0) await rest.editOriginal(i.application_id, i.token, body(p));
        else await rest.followup(i.application_id, i.token, body(p));
      } catch (e) {
        this.#o.log(`Discord の口: /san の返事を出せない（${why(e)}）`);
        return;
      }
    }
  }
}

// 押した本人にだけ見える返事（鳴らさない・URL の先読みをしない）。全文は呼び手が出口を通した物。ここでも 2000 字を超えない
function body(content: string): MessageBody {
  const text = content.length > 2000 ? content.slice(0, 1990) + " …" : content;
  return { content: text, flags: MessageFlag.Ephemeral | MessageFlag.SuppressEmbeds, allowed_mentions: { parse: [] } };
}

// 押された下位の命令と、その値（文字列）
function subOf(i: Interaction): { name: string; options: Map<string, string> } {
  const top = i.data?.options?.[0];
  const options = new Map<string, string>();
  if (!top || top.type !== CommandOptionType.SubCommand) return { name: "", options };
  for (const o of top.options ?? []) if (o.value !== undefined) options.set(o.name, String(o.value));
  return { name: top.name, options };
}

function focusedOf(i: Interaction): InteractionOption | undefined {
  return i.data?.options?.[0]?.options?.find((o) => o.focused === true);
}
