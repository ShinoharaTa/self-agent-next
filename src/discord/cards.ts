// カード（docs/design/discord.md §1.1・§3.1・§3.3・§3.4・§6 の 4。D7）: 承認待ちと質問を、口が `#右腕` に Bot の投稿で出し、押下で答える。
// - 出す: Server の出来事（SSE の approval。Progress から受ける）で pending が来たら、A17 の中身を機械的に並べて 1 枚出し、
//   直後に A26 で登録する（投稿の id・本文の SHA-256）。登録できなかったカードはボタンを外して「押せない」と書く。
//   同じ承認に 2 枚目を出さない: 口の DB に先に 1 行を作り（在れば出さない）、送り直しは同じ nonce（enforce_nonce）で送る
// - 中身（§3.3）: どのプロジェクト・セッションか・道具・理由（型の名前・分類器の理由）・危険の印・入力の全文・字数・input の SHA-256 の頭 12 桁・
//   残りの時間。全部を出口の関数（src/outlet）に通す。1800 字以内は 1 通、7200 字までは分けて最後の通にボタン、それより長い物は頭だけ。
//   ` は ˋ に替える（囲いを破らせない）。許すボタンは、危険の印・伏せた所が在る・切った物には出さない（断るは出す）
// - 危険の印（D8。§3.3・§6 の PIN）: 見せた物が台帳と同じで、見慣れない指定・見慣れない字・長い空白の後ろの続きが無い時だけ［許す…］（1 段目）。
//   押すと押した人にだけ modal（要点 = 道具・命令の頭・危険の理由と、PIN の欄）。送信を受けて A18 に 3 項目 + confirm + pin を付けて送る。
//   PIN は口のログ・口の DB・応えのどこにも残さない（A18 に渡すだけ）。PIN が未設定か閉じているかは口に見せない（A3 は via=cli だけ）ので、
//   その時は送信を Server が断り、その文を押した人にだけ返す
// - PIN の知らせ（Server の notices の kind 'pin'。違えた・閉じた・違いの後に許した）と右腕の上限の知らせ（kind 'hand'。D9b）と、
//   ターンの誤り・中断（kind 'failed'・'interrupted'。D11。§1.1「誤り・中断は #右腕 にも（mention）」）: SSE で受け、#右腕 に 1 行（オーナーを鳴らす）。
//   送れなければ HOLD_MS まで送り直す。繋いだ（繋ぎ直した）時は、口が落ちていた間に出来た未処理の物を NOTICE_CATCHUP_MS まで遡って出す
//   （出した物は口の DB に印。新しい方から NOTICE_CATCHUP_MAX 件・残りは数だけ）
// - 鳴らすかは src/core/ring.ts の表（D11）。1 投稿に mention は 1 回
// - 質問: 問いが 1 つの時だけ、選択肢のボタン（複数選べる問いは select）と［その他（自由入力）］（modal）。問いが 2 つ以上は CLI
// - 押下（INTERACTION_CREATE）: 押した人がオーナーか・Bot 自身の投稿（webhook でない）か・口の DB に登録したカードの投稿か・本文の
//   SHA-256 が合うか・custom_id がそのカードの物か、を見てから type 6 で即応答（3 秒の内）→ A18 に actor_user_id・message_id・
//   input_sha256（A17 の値を口の DB に持たせた物）を付けて送る。決め手は Server の照合（§3.4）。断られたら押した人にだけ見える返事
// - 決まった（Discord・CLI・時間切れ・ターンが止まった）: ボタンを外し、結果（どう・誰が・いつ）を足した本文に REST で書き換える
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, Unreachable } from "../cli/client.ts";
import type { RingEvent } from "../core/ring.ts";
import { outlet, outletLine } from "../outlet/outlet.ts";
import type { Places } from "./places.ts";
import type { ServerApi } from "./progress.ts";
import { DiscordHttpError, type Rest } from "./rest.ts";
import { ringedFor } from "./ring.ts";
import type { CardPart, CardRow, CardSpec, PortStore } from "./store.ts";
import {
  ButtonStyle, CallbackType, ComponentType, ErrorCode, InteractionType, MessageFlag, TextInputStyle,
  type ActionRow, type Button, type Interaction, type InteractionResponse, type MessageBody, type Snowflake,
} from "./types.ts";

export const CARD_ONE_MAX = 1800;       // 1 通に全部（§3.3 の 2）
export const CARD_SPLIT_MAX = 7200;     // 分けて出す上限。超えたら頭だけ（許すは出さない）
export const PART_MAX = 2000;           // 1 通の上限（UTF-16 の単位。頭・注記・囲いの印を含む）
export const HEAD_MAX = 1500;           // 切った時に見せる頭
export const NAME_MAX = 60;             // プロジェクト・セッションの名前
export const REASON_MAX = 300;          // 分類器の理由
export const LABEL_MAX = 80;            // ボタンの字（Discord の上限）
export const OPTION_MAX = 100;          // select の選択肢の字
export const MODAL_LABEL_MAX = 45;      // modal の題と入力の名前
export const ANSWER_MAX = 4000;         // 自由入力の字
export const OPTIONS_MAX = 20;          // 選択肢のボタン（4 行 × 5）。超えたら CLI
export const PIN_INPUT_MIN = 6;         // modal の PIN の欄（Server の決まり: 6 桁以上の数字か 8 字以上・64 字まで。src/core/pin.ts）
export const PIN_INPUT_MAX = 64;
export const ABOUT_HEAD_MAX = 300;      // modal の要点に出す命令の頭
export const RETRY_BASE_MS = 2_000;     // 出せない時の待ち（倍々・上限 RETRY_MAX_MS。承認が決まるか時間が切れるまで）
export const RETRY_MAX_MS = 60_000;
export const FINISH_TRIES = 5;          // 書き換えの試し（超えたら次に繋いだ時か、押された時に）
const PREFIX = "san";
const CLASSIFIER_LINE = "分類器が止め続けたので訊きます";
export const HOLD_MS = 10 * 60_000;     // PIN の知らせを送り直し続ける長さ（進み具合の HOLD_MS と同じ）
export const NOTICE_CATCHUP_MS = 24 * 60 * 60_000;   // 繋いだ時に遡って出す知らせの古さ（設計に数が無いので毎朝の記録の窓と同じ 24 時間）
export const NOTICE_CATCHUP_MAX = 5;                 // 繋いだ時に遡って 1 行ずつ出す数（残りは「ほか N 件」の 1 行）
// #右腕 に出す知らせの種類 → 鳴らすかの表の出来事
const NOTICE_RING: Record<string, RingEvent> = {
  pin: "pin", hand: "hand_limit", failed: "turn_failed", interrupted: "turn_interrupted", done: "turn_done", signin_expiry: "signin",
};
const TURN_NOTICE: Record<string, string> = { failed: "誤りで止まった", interrupted: "中断した", done: "終わった" };

// A17 の形（使う欄だけ）
export type ApprovalView = {
  id: string; kind: "permission" | "question"; session_id: string; turn_id: string; tool: string; summary: string;
  input: Record<string, unknown>; questions?: unknown; rule: string; kinds: string[] | null; danger: boolean;
  status: string; expires_at: number; decided_at: number | null; via: string | null; input_sha256: string;
};
type SessionView = { id: string; title: string; project: { id: string; name: string } };
type Question = { question?: unknown; header?: unknown; options?: unknown; multiSelect?: unknown };
type NoticeItem = { id: string; kind: string; body: string; created_at: number; session: { id: string; title: string; project?: { name: string } } | null; hand_report?: boolean };

// 口が #右腕 に出す知らせか。終わり（done）は Server が「右腕が報告しない」と言った物だけ（欄が無ければ出さない側）
const ownNotice = (n: NoticeItem): boolean => Object.hasOwn(NOTICE_RING, n.kind) && (n.kind !== "done" || n.hand_report === false);

export type CardsRest = Pick<Rest, "createMessage" | "editMessage" | "channelMessages" | "interactionCallback" | "followup">;

export type CardsOptions = {
  server: ServerApi;
  rest: CardsRest;
  store: PortStore;
  places: Pick<Places, "hand" | "inGuild">;
  guildId: Snowflake;
  botId: Snowflake;
  ownerId: Snowflake;
  token: string;                              // 出口で必ず伏せる（Bot のトークン）
  strictOf: (turnId: string) => boolean;      // そのターンが厳しい設定か（Progress の覚え。知らないターンは厳しい側）
  log: (line: string) => void;
  onDisabled: () => void;
  onFailed?: (a: ApprovalView, line: string) => void;   // カードを出せなかった（スレッドに 1 行。Progress へ）
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  retryBaseMs?: number;
};

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const len = (s: string): number => [...s].length;
const cut = (s: string, n: number): string => [...s].slice(0, n).join("");

// 型・理由の名前（rule が san の型でない物）
const RULE_TEXT: Record<string, string> = {
  classifier: "分類器が止め続けた",
  auto_unchecked: "分類器が見ていない",
  auto: "オートモードで訊かれた",
};

// 決まった物の言葉（カードの書き換えとスレッドの 1 行）
export function decisionWords(a: Pick<ApprovalView, "kind" | "status" | "via">): { what: string; who: string } {
  const what = a.status === "allowed" ? (a.kind === "question" ? "答えた" : "許した")
    : a.status === "denied" ? "断った"
    : a.status === "expired" ? "時間切れで断った"
    : a.status === "cancelled" ? "取り消した（ターンが止まった）"
    : a.status;
  const who = a.via === "discord" ? "オーナー · Discord"
    : a.via === "cli" ? "オーナー · CLI"
    : a.via === "web" ? "オーナー · Web"
    : a.via === "timer" ? "Server · 時間切れ"
    : a.via === "system" ? "Server"
    : "不明";
  return { what, who };
}

export function resultLine(a: Pick<ApprovalView, "kind" | "status" | "via" | "decided_at">): string {
  const { what, who } = decisionWords(a);
  return `→ ${what}（${who}）${a.decided_at ? ` · <t:${Math.floor(a.decided_at / 1000)}:t>` : ""}`;
}

// Bash・Monitor の command のほかの鍵: 知っている物（値を出す）と、説明（値は出さない）。ほかの鍵・名前が危なげな鍵は［許す］を出さない
const KNOWN_EXTRA = new Set(["timeout", "run_in_background"]);
const RISKY_KEY = /danger|unsafe|sandbox|bypass|skip/i;

// command のほかの指定（囲いの中の command の下に 1 行。鍵と値。値が文字列・数・真偽でなければ JSON）。odd は見慣れない指定が在る
export function otherSpecs(a: Pick<ApprovalView, "tool" | "input">): { line: string; odd: boolean } {
  const i = a.input ?? {};
  if (!((a.tool === "Bash" || a.tool === "Monitor") && typeof i.command === "string")) return { line: "", odd: false };
  const shown: string[] = [];
  let odd = false;
  for (const [k, v] of Object.entries(i)) {
    if (k === "command") continue;
    if (k === "description") {
      shown.push("説明あり");
      continue;
    }
    if (!KNOWN_EXTRA.has(k) || RISKY_KEY.test(k)) odd = true;
    shown.push(`${k}=${typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}`);
  }
  return { line: shown.length > 0 ? `ほかの指定: ${shown.join(" · ")}` : "", odd };
}

// 入力の全文（Bash・Monitor は命令と、その下にほかの指定の 1 行。ほかは JSON）
export function inputText(a: Pick<ApprovalView, "tool" | "input">): string {
  const i = a.input ?? {};
  if ((a.tool === "Bash" || a.tool === "Monitor") && typeof i.command === "string") {
    const o = otherSpecs(a);
    return o.line === "" ? i.command : `${i.command}\n${o.line}`;
  }
  return JSON.stringify(i, null, 2);
}

// 出口を通した 1 行（名前など）。伏せた数を足す。欄の区切りの字（·）は別の字に替える（san の欄と見分けさせない）
function line(s: string, max: number, count: { masked: number }): string {
  const r = outletLine(s, max);
  count.masked += r.masked;
  return r.text.replace(/·/g, "･");
}

// カードの入力から除く字（見えない・向きを変える・紛らわしい空白・\n \t のほかの制御文字・タグ文字）。在れば［許す］を出さない
const REMOVED = /[\u00ad\u115f\u1160\u200b-\u200f\u202a-\u202e\u2028\u2029\u2060-\u2064\u2066-\u2069\u3164\ufeff\uffa0]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|[\u{e0000}-\u{e007f}]/gu;
// 見慣れた字（ASCII・ひらがな・カタカナ・漢字・全角の記号と句読点）。ほかは「見慣れない字」と書く（同形の字。［許す］は出す）
const FAMILIAR = /[\u0000-\u007f\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/u;
const LONG_BLANK = /(?:[ \t\u3000]{40,}|\n{10,})[\s\S]*\S/;

// カードの入力（``` の中に出す）: 除く字を除き、` を ˋ に替え、伏せ（秘密）だけを掛ける（記法の無害化は掛けない）。
// 台帳の生の入力（表示の形）と 1 字でも違えば same = false（［許す］を出さない）。違いの種類を返す
export function shownInput(raw: string, o: { strict: boolean; token: string }): { text: string; same: boolean; masked: number; removed: number; ticks: boolean; unfamiliar: number; blank: boolean } {
  const removed = (raw.match(REMOVED) ?? []).length;
  const clean = raw.replace(REMOVED, "");
  const ticks = clean.includes("`");
  const r = outlet(clean.replace(/`/g, "ˋ"), { strict: o.strict, max: Number.MAX_SAFE_INTEGER, secrets: [o.token], markup: false });
  const at = r.masked > 0 ? r.text.lastIndexOf("\n（伏せた") : -1;
  const text = at >= 0 ? r.text.slice(0, at) : r.text;
  const unfamiliar = [...clean].filter((ch) => !FAMILIAR.test(ch)).length;
  return { text, same: text === raw, masked: r.masked, removed, ticks, unfamiliar, blank: LONG_BLANK.test(clean) };
}

function questionsOf(a: ApprovalView): Question[] {
  const qs = a.questions ?? a.input?.questions;
  return Array.isArray(qs) ? qs.filter((q): q is Question => typeof q === "object" && q !== null) : [];
}

function optionsOf(q: Question): { label: string; description: string }[] {
  if (!Array.isArray(q.options)) return [];
  return q.options.map((o: any) => ({ label: typeof o?.label === "string" ? o.label : "", description: typeof o?.description === "string" ? o.description : "" }));
}

export type CardContext = { project: string; title: string; reason: string | null; ownerId: Snowflake; strict: boolean; token: string };
export type BuiltCard = { parts: string[]; spec: CardSpec };

// UTF-16 の単位で数える（Discord の 2000 の数え方は確かめていないので、多く数える側）
const u16 = (s: string): number => s.length;

// u16 で budget に収まる頭（字の途中で切らない）
function fit(chars: string[], from: number, budget: number): number {
  let n = 0;
  let to = from;
  while (to < chars.length && n + chars[to]!.length <= budget) n += chars[to++]!.length;
  return to;
}

// カードの中身（Server の中身を機械的に並べる。§3.3 の 1〜3）。parts は出す順の本文（最後の通にボタン）。どの通も PART_MAX（UTF-16）以内
export function buildCard(a: ApprovalView, c: CardContext): BuiltCard {
  const count = { masked: 0 };
  const left = `残り <t:${Math.floor(a.expires_at / 1000)}:R>`;
  // 題・理由は san の欄（道具・型・残り）の後ろ
  const where = `${line(c.project, NAME_MAX, count)} · ${line(c.title, NAME_MAX, count)}`;
  if (a.kind === "question") return buildQuestion(a, c, `<@${c.ownerId}> 【質問】${left} · ${where}`, count);

  const kinds = (a.kinds ?? [a.rule]).filter((k) => !(k in RULE_TEXT));
  const why: string[] = [];
  if (a.rule in RULE_TEXT) why.push(RULE_TEXT[a.rule]!);
  if (kinds.length > 0) why.push(`型 ${kinds.map((k) => line(k, 40, count)).join("・")}`);
  if (a.danger) why.push("危険の印");
  const reason = c.reason ? ` · 理由: ${line(c.reason, REASON_MAX, count)}` : "";
  const head = `<@${c.ownerId}> 【承認】${line(a.tool, 80, count)} · ${why.join(" · ") || "型 ?"} · ${left} · ${where}${reason}`;
  const headMasked = count.masked;

  const raw = inputText(a);
  const body = shownInput(raw, c);
  const tooLong = len(body.text) > CARD_SPLIT_MAX;
  const same = body.same && headMasked === 0 && !tooLong;
  const notes: string[] = [];
  if (!same) {
    const diff: string[] = [];
    if (body.masked > 0) diff.push(`伏せた ${body.masked} か所`);
    if (headMasked > 0) diff.push(`名前で伏せた ${headMasked} か所`);
    if (body.ticks) diff.push("` を ˋ に置き換えた");
    if (body.removed > 0) diff.push(`見えない字を ${body.removed} 個除いた`);
    if (tooLong) diff.push(`切った（全 ${len(raw)} 字のうち頭だけ）`);
    if (diff.length === 0) diff.push("表示が元と違う");
    notes.push(`見せた物が元の入力と違う（${diff.join("・")}）。全文は CLI（\`san approval show ${a.id}\`）。許すのは CLI で`);
  }
  if (body.unfamiliar > 0) notes.push(`見慣れない字が ${body.unfamiliar} 個（似た形の別の字かもしれない）`);
  if (body.blank) notes.push("長い空白の後ろに続きが在る");
  const odd = otherSpecs(a).odd;
  if (odd) notes.push(`見慣れない指定が在る（ほかの指定の行）。許すのは CLI で（\`san approve ${a.id}\`）`);
  // 危険の印は 2 段（D8）: 見せた物が同じ・見慣れない指定が無い・見慣れない字と長い空白の後ろの続きが無い時だけ［許す…］（危険のカードだけ厳しく）
  const murky = body.blank || body.unfamiliar > 0;
  const twoStep = a.danger && same && !odd && !murky;
  if (a.danger) {
    const cli = `許すなら CLI で \`san approve ${a.id} --danger\``;
    notes.push(twoStep ? `危険の印: ［許す…］で PIN を打つ（2 段目。PIN が未設定・閉じている時は通らない）。${cli}`
      : !same || odd ? `危険の印: 見えていない所が在るので Discord からは許せない。${cli}`
      : `危険の印: 見慣れない字か長い空白が在るので Discord からは許せない。${cli}`);
  }
  const foot = [`全 ${len(raw)} 字・${tooLong ? "切った" : "切れ無し"}`, ...notes].join("\n");
  const spec: CardSpec = {
    kind: "permission", allow: !a.danger && same && !odd, deny: true,
    ...(twoStep ? { pin: { about: aboutOf(a.tool, body.text, [...kinds.map((k) => line(k, 40, count)), "危険の印"]) } } : {}),
  };
  const fence = (t: string): string => `\`\`\`\n${t}\n\`\`\``;

  if (tooLong) {
    const chars = [...body.text];
    const mark = " …［切った］";
    const to = Math.min(HEAD_MAX, fit(chars, 0, PART_MAX - u16(head) - u16(foot) - u16(mark) - 12));
    return { parts: [`${head}\n${fence(chars.slice(0, to).join("") + mark)}\n${foot}`], spec };
  }
  const one = `${head}\n${fence(body.text)}\n${foot}`;
  if (len(body.text) <= CARD_ONE_MAX && u16(one) <= PART_MAX) return { parts: [one], spec };
  // 分ける: 本体の通（最初の通だけ頭の行）と、ボタンの付く最後の通（頭の行・上の N 通が本体・字数と注記）
  const chars = [...body.text];
  const chunks: string[] = [];
  for (let i = 0; i < chars.length;) {
    const over = (chunks.length === 0 ? u16(head) + 1 : 0) + 30;   // （i/n）と囲い
    const to = Math.max(i + 1, fit(chars, i, PART_MAX - over));
    chunks.push(chars.slice(i, to).join(""));
    i = to;
  }
  const parts = chunks.map((ch, i) => `${i === 0 ? `${head}\n` : ""}（${i + 1}/${chunks.length}）\n${fence(ch)}`);
  parts.push(`${head}\n上の ${chunks.length} 通が本体（入力の全文）\n${foot}`);
  return { parts, spec };
}

// modal に出す要点（道具・命令の頭・危険の理由）。見せた物が台帳と同じ時だけ作る（伏せ・置き換えが無いので body のまま）
function aboutOf(tool: string, text: string, why: string[]): string {
  const head = len(text) > ABOUT_HEAD_MAX ? `${cut(text, ABOUT_HEAD_MAX)} …（全 ${len(text)} 字。全文はカード）` : text;
  return `道具: ${outletLine(tool, 80).text}\n危険の理由: ${why.join("・")}\n命令の頭:\n${head}`;
}

function buildQuestion(a: ApprovalView, c: CardContext, head: string, count: { masked: number }): BuiltCard {
  const qs = questionsOf(a);
  const lines: string[] = [];
  for (const q of qs) {
    const header = typeof q.header === "string" && q.header !== "" ? `［${q.header}］` : "";
    lines.push(`${header}${typeof q.question === "string" ? q.question : "?"}`);
    optionsOf(q).forEach((o, i) => lines.push(`${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`));
    if (q.multiSelect === true) lines.push("（複数選べる）");
  }
  // ``` の外に出すので、出口と記法の無害化を両方掛ける
  const r = outlet(lines.join("\n"), { strict: c.strict, max: Number.MAX_SAFE_INTEGER, secrets: [c.token] });
  count.masked += r.masked;
  const at = r.masked > 0 ? r.text.lastIndexOf("\n（伏せた") : -1;
  let text = plainText(at >= 0 ? r.text.slice(0, at) : r.text);
  const q = qs[0];
  const options = q ? optionsOf(q) : [];
  const shown = options.map((o) => outletLine(o.label, LABEL_MAX).text);
  const notes: string[] = [];
  let answerable = qs.length === 1 && typeof q?.question === "string" && options.length > 0 && options.length <= OPTIONS_MAX
    && options.every((o) => o.label !== "" && u16(o.label) <= LABEL_MAX) && new Set(shown).size === shown.length;
  if (qs.length > 1) notes.push(`問いが ${qs.length} 個あるので Discord では答えられない。CLI で \`san answer ${a.id} …\``);
  else if (!answerable) notes.push(`この問いは Discord では答えられない（選択肢が長い・同じに見える・多いなど）。CLI で \`san answer ${a.id} …\``);
  if (count.masked > 0) {
    answerable = false;
    notes.push(`伏せた ${count.masked} か所。全文は CLI（\`san approval show ${a.id}\`）。答えるのは CLI で`);
  }
  const room = PART_MAX - u16(head) - 400;
  if (u16(text) > room) {
    answerable = false;
    text = [...text].slice(0, fit([...text], 0, room)).join("") + " …［切った］";
    notes.push(`長いので切った。全文は CLI（\`san approval show ${a.id}\`）。答えるのは CLI で`);
  }
  const spec: CardSpec = {
    kind: "question", allow: false, deny: false,
    ...(answerable && q ? { question: { text: q.question as string, labels: options.map((o) => o.label), multi: q.multiSelect === true, other: true } } : {}),
  };
  return { parts: [[head, text, ...notes].join("\n")], spec };
}

// 質問の本文（``` の外）の記法の残り（親の宿題。D11）: 太字・斜体の * は全角に、行頭の >（引用）は全角に、裸の URL は [:] で押せない形に
export function plainText(s: string): string {
  return s.replace(/\*/g, "＊").replace(/^([ \t]*)>/gm, "$1＞").replace(/\b(https?|ftp):\/\//gi, "$1[:]//");
}

// ボタンの付く行（spec から。custom_id は san:<動き>:<承認の id>[:<選択肢の番号>]）
export function componentsOf(approvalId: string, spec: CardSpec): ActionRow[] {
  const id = (act: string, n?: number): string => `${PREFIX}:${act}:${approvalId}${n === undefined ? "" : `:${n}`}`;
  const btn = (label: string, style: number, custom_id: string): Button => ({ type: ComponentType.Button, style, label, custom_id });
  if (spec.kind === "permission") {
    const row: Button[] = [];
    if (spec.allow) row.push(btn("許す", ButtonStyle.Success, id("a")));
    if (spec.pin) row.push(btn("許す…（PIN）", ButtonStyle.Success, id("p")));
    if (spec.deny) row.push(btn("断る", ButtonStyle.Danger, id("d")));
    return row.length > 0 ? [{ type: ComponentType.ActionRow, components: row }] : [];
  }
  const q = spec.question;
  if (!q) return [];
  const rows: ActionRow[] = [];
  if (q.multi) {
    rows.push({
      type: ComponentType.ActionRow,
      components: [{
        type: ComponentType.StringSelect, custom_id: id("s"), min_values: 1, max_values: q.labels.length, placeholder: "選ぶ（複数可）",
        options: q.labels.map((l, i) => ({ label: outletLine(l, OPTION_MAX).text, value: String(i) })),
      }],
    });
  } else {
    for (let i = 0; i < q.labels.length; i += 5) {
      rows.push({ type: ComponentType.ActionRow, components: q.labels.slice(i, i + 5).map((l, j) => btn(outletLine(l, LABEL_MAX).text, ButtonStyle.Primary, id("o", i + j))) });
    }
  }
  if (q.other) rows.push({ type: ComponentType.ActionRow, components: [btn("その他（自由入力）", ButtonStyle.Secondary, id("x"))] });
  return rows;
}

const CUSTOM_ID = /^san:([adosxmpk]):([a-z0-9]{1,64})(?::(\d{1,2}))?$/;

// 押下を受けない理由（押した人にだけ見える定型文）
export const REFUSE = {
  notOwner: "押せるのはオーナーだけです",
  notCard: "san が出して登録したカードでないので受けません",
  tampered: "このボタンは受けません（カードと合わない）",
  changed: "カードの本文が出した時と違うので受けません",
  dead: "このカードは Server に登録できなかったので押せません。CLI で答えてください",
  decided: "もう決まっています",
  notReady: "今は受けられません。CLI で答えてください",
  partsGone: "カードの前の通（本体）が消えているので受けません。CLI で答えてください",
} as const;

class Disabled extends Error {}
class Retry extends Error {}

type Press = { row: CardRow; action: string; body: Record<string, unknown> } | { row: CardRow; action: "x" | "p" };

export class Cards {
  readonly #o: CardsOptions;
  readonly #now: () => number;
  readonly #ac = new AbortController();
  readonly #chains = new Map<string, Promise<void>>();   // 承認ごとに順に（出す・書き換えるを重ねない）
  readonly #noticed = new Set<string>();                  // 出した（出している）PIN の知らせの id
  #stopped = false;

  constructor(o: CardsOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  stop(): void {
    this.#stopped = true;
    this.#ac.abort();
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  // 承認の出来事（SSE の approval。Progress から）
  onApproval(a: unknown): void {
    if (this.#stopped || !isView(a)) return;
    if (a.status === "pending") this.#chain(a.id, () => this.#post(a));
    else this.#chain(a.id, () => this.#finish(a));
  }

  // 繋いだ（繋ぎ直した）: 決まっていないカードを確かめ、カードの無い承認待ちに出す（SSE は状態を出し直さない）。
  // 口が落ちていた間の知らせ（PIN・上限・誤り・中断）も出す（D11）
  onHello(): void {
    if (this.#stopped) return;
    void this.#catchUp().catch((e: unknown) => this.#o.log(`Discord の口: カードを確かめ直せない（${why(e)}）`));
    void this.#catchUpNotices().catch((e: unknown) => this.#o.log(`Discord の口: 知らせを確かめ直せない（${why(e)}）`));
  }

  // 終わるまで待つ（テストの台）
  async idle(): Promise<void> {
    while (this.#chains.size > 0) await Promise.allSettled([...this.#chains.values()]);
  }

  #chain(id: string, fn: () => Promise<void>): void {
    const prev = this.#chains.get(id) ?? Promise.resolve();
    const next = prev.then(() => (this.#stopped ? undefined : fn())).catch((e: unknown) => {
      if (e instanceof Disabled) return this.#disable();
      this.#o.log(`Discord の口: カードを扱えない（${why(e)}）`);
    });
    this.#chains.set(id, next);
    void next.finally(() => {
      if (this.#chains.get(id) === next) this.#chains.delete(id);
    });
  }

  #disable(): void {
    if (this.#stopped) return;
    this.#o.log("Discord の口: Server で無効（discord_off）。カードを出さずに止まる");
    this.stop();
    this.#o.onDisabled();
  }

  async #sleep(ms: number): Promise<boolean> {
    if (this.#stopped) return false;
    try {
      await (this.#o.sleep ? this.#o.sleep(ms, this.#ac.signal) : delay(ms, undefined, { signal: this.#ac.signal }));
    } catch {
      return false;
    }
    return !this.#stopped;
  }

  async #call<T>(method: string, path: string, body?: Record<string, unknown>): Promise<T> {
    try {
      return await this.#o.server.call<T>(method, path, body);
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") throw new Disabled();
      throw e;
    }
  }

  async #flag(): Promise<void> {
    const s = await this.#call<{ discord?: { enabled?: unknown } }>("GET", "/api/status");
    if (s.discord?.enabled !== true) throw new Disabled();
  }

  async #view(id: string): Promise<ApprovalView | null> {
    try {
      return await this.#call<ApprovalView>("GET", `/api/approvals/${encodeURIComponent(id)}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }
  }

  async #catchUp(): Promise<void> {
    const { store } = this.#o;
    for (const row of store.openCards()) {
      if (this.#stopped) return;
      const a = await this.#view(row.approvalId);
      if (a === null) store.setCardState(row.approvalId, "final");
      else if (a.status === "pending") {
        if (row.state === "posting") this.#chain(a.id, () => this.#post(a));
      } else this.#chain(a.id, () => this.#finish(a));
    }
    const inbox = await this.#call<{ waiting?: { approval?: unknown }[] }>("GET", "/api/inbox");
    for (const n of inbox.waiting ?? []) {
      const a = n.approval;
      if (isView(a) && a.status === "pending" && store.card(a.id) === null) this.#chain(a.id, () => this.#post(a));
    }
  }

  // ---- 出す ----

  // 分類器が止め続けた理由（Server が承認の前に書いた system の行。同じターンの最後の物）
  async #reason(a: ApprovalView): Promise<string | null> {
    if (a.rule !== "classifier") return null;
    try {
      const r = await this.#call<{ lines: { turn_id: string | null; kind: string; body: { text?: unknown } }[] }>(
        "GET", `/api/sessions/${encodeURIComponent(a.session_id)}/lines?limit=100`);
      const l = [...r.lines].reverse().find((x) => x.kind === "system" && x.turn_id === a.turn_id && typeof x.body?.text === "string" && x.body.text.startsWith(CLASSIFIER_LINE));
      if (!l) return null;
      const m = /（理由: ([\s\S]*)）$/.exec(l.body.text as string);
      return m ? m[1]! : null;
    } catch (e) {
      if (e instanceof Disabled) throw e;
      return null;
    }
  }

  async #post(first: ApprovalView): Promise<void> {
    const { store, places } = this.#o;
    const until = first.expires_at;
    for (let n = 0; !this.#stopped; n++) {
      try {
        let row = store.card(first.id);
        if (row && row.state !== "posting") return;   // 出した（2 枚目を出さない）
        await this.#flag();
        const a = n === 0 && !row ? first : await this.#view(first.id);
        if (a === null) return;
        if (a.status !== "pending") {
          if (row) await this.#finish(a);
          return;
        }
        if (!row) {
          const hand = places.hand;
          if (hand === null || !places.inGuild(hand)) throw new Retry("#右腕 がまだ無い");
          const s = await this.#call<{ session: SessionView }>("GET", `/api/sessions/${encodeURIComponent(a.session_id)}`);
          const built = buildCard(a, {
            project: s.session.project.name, title: s.session.title, reason: await this.#reason(a),
            ownerId: this.#o.ownerId, strict: this.#o.strictOf(a.turn_id), token: this.#o.token,
          });
          const parts: CardPart[] = built.parts.map((text) => ({ text, nonce: randomBytes(12).toString("hex"), id: null }));
          if (!store.addCard({ approvalId: a.id, sessionId: a.session_id, channelId: hand, parts, inputSha256: a.input_sha256, spec: built.spec })) return;
          row = store.card(a.id)!;
        }
        await this.#send(row);
        return;
      } catch (e) {
        if (e instanceof Disabled) throw e;
        const retry = e instanceof Retry || e instanceof Unreachable || (e instanceof ApiError && e.status >= 500)
          || (e instanceof DiscordHttpError && (e.status === 0 || e.status === 429 || e.status >= 500));
        if (!retry) {
          this.#o.log(`Discord の口: カードを出せない（${why(e)}）。CLI で答えてください`);
          const row = store.card(first.id);
          if (row && row.state === "posting") store.setCardState(first.id, row.messageId === null ? "final" : "dead");
          await this.#failed(first);
          return;
        }
        if (this.#now() >= until) return;
        this.#o.log(`Discord の口: カードを出せない（${why(e)}）。待って出し直す`);
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(n, 10)))) return;
      }
    }
  }

  // カードを出せなかった: スレッドに 1 行（Progress）と、#右腕 に 1 行（オーナーを鳴らす）
  async #failed(a: ApprovalView): Promise<void> {
    const text = `カードを出せなかった。CLI で \`san approval show ${a.id}\``;
    this.#o.onFailed?.(a, text);
    await this.#say(text, "card_failed");
  }

  // 分けたカードの前の通（本体）が全部まだ在るか（押下の時に 1 回だけ GET。最初の通より後の投稿を 100 まで）
  async #partsAlive(row: CardRow): Promise<boolean> {
    const before = row.parts.slice(0, -1).map((p) => p.id);
    if (before.length === 0) return true;
    if (before.some((id) => id === null)) return false;
    try {
      const list = await this.#o.rest.channelMessages(row.channelId, { after: (BigInt(before[0]!) - 1n).toString(), limit: 100 });
      const have = new Set(list.map((m) => m.id));
      return before.every((id) => have.has(id!));
    } catch {
      return false;   // 確かめられなければ受けない
    }
  }

  // 出していない通を出し（同じ nonce）、最後の通を登録する（A26）
  async #send(row: CardRow): Promise<void> {
    const { store, rest, server } = this.#o;
    const parts = row.parts.map((p) => ({ ...p }));
    const last = parts.length - 1;
    for (let i = 0; i <= last; i++) {
      const p = parts[i]!;
      if (p.id !== null) continue;
      if (!this.#o.places.inGuild(row.channelId)) throw new Error("#右腕 が設定の guild の置き場でない");
      // 鳴らすのはカードの頭のオーナーだけ（§4・D11。頭の <@owner> は buildCard が付ける。2 通目からは鳴らさない）
      const ring = ringedFor("card", this.#o.ownerId, p.text, { first: i === 0 });
      const msg = await rest.createMessage(row.channelId, {
        content: p.text,
        allowed_mentions: ring.allowed_mentions,
        flags: ring.flags,
        nonce: p.nonce, enforce_nonce: true,
        ...(i === last ? { components: componentsOf(row.approvalId, row.spec) } : {}),
      });
      p.id = msg.id;
      store.setCardParts(row.approvalId, parts);
      if (i === last) {
        const content = typeof msg.content === "string" ? msg.content : p.text;
        store.setCardMessage(row.approvalId, msg.id, content, sha256(content));
      }
    }
    const fresh = store.card(row.approvalId)!;
    if (fresh.messageId === null || fresh.contentSha256 === null) throw new Error("ボタンの付く通の id が無い");
    try {
      await server.call("POST", `/api/approvals/${encodeURIComponent(row.approvalId)}/card`, { message_id: fresh.messageId, content_sha256: fresh.contentSha256 });
      store.setCardState(row.approvalId, "live");
    } catch (e) {
      if (e instanceof ApiError && e.code === "discord_off") throw new Disabled();
      if (e instanceof Unreachable || (e instanceof ApiError && e.status >= 500)) throw e;   // 送り直す（出した通はそのまま）
      if (e instanceof ApiError && e.code === "already_decided") {
        const a = await this.#view(row.approvalId);
        if (a) return this.#finish(a);
      }
      // 登録できない（先に登録した物が在る・ほか）: ボタンを外して押せないと書く
      this.#o.log(`Discord の口: カードを登録できない（${e instanceof ApiError ? e.code : why(e)}）。押せない形にする`);
      const text = clip2000(`${fresh.content}\n（Server に登録できなかったので押せない。CLI で答えてください）`);
      await this.#edit(fresh, text).catch(() => undefined);
      store.setCardState(row.approvalId, "dead", { text, sha256: sha256(text) });
    }
  }

  // ---- 決まった: ボタンを外して結果を書く ----

  async #finish(a: ApprovalView): Promise<void> {
    const { store } = this.#o;
    const row = store.card(a.id);
    if (!row || row.state === "final" || a.status === "pending") return;
    if (row.messageId === null) {
      store.setCardState(a.id, "final");
      return;
    }
    const base = row.state === "dead" ? row.content.replace(/\n（Server に登録できなかったので押せない。CLI で答えてください）$/, "") : row.content;
    const text = clip2000(`${base}\n${resultLine(a)}`);
    for (let n = 0; n < FINISH_TRIES && !this.#stopped; n++) {
      try {
        await this.#edit(row, text);
        store.setCardState(a.id, "final", { text, sha256: sha256(text) });
        return;
      } catch (e) {
        if (e instanceof DiscordHttpError && (e.code === ErrorCode.UnknownMessage || e.code === ErrorCode.UnknownChannel)) {
          store.setCardState(a.id, "final");   // 消されていた
          return;
        }
        if (!(e instanceof DiscordHttpError && (e.status === 0 || e.status === 429 || e.status >= 500))) {
          this.#o.log(`Discord の口: カードを書き換えられない（${why(e)}）`);
          return;
        }
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** n))) return;
      }
    }
  }

  #edit(row: CardRow, content: string): Promise<unknown> {
    return this.#o.rest.editMessage(row.channelId, row.messageId!, { content, components: [], allowed_mentions: { parse: [] } });
  }

  // ---- 押下 ----

  // 押下を受けるか（同期。口の DB だけを見る）。受けない時は押した人に返す文
  check(i: Interaction): Press | string {
    const d = i.data ?? {};
    const m = CUSTOM_ID.exec(d.custom_id ?? "");
    if (!m) return REFUSE.tampered;
    const [, action, approvalId, nRaw] = m as unknown as [string, string, string, string | undefined];
    const presser = i.member?.user ?? i.user;
    if (i.guild_id !== this.#o.guildId || !presser || presser.id !== this.#o.ownerId || presser.bot === true) return REFUSE.notOwner;
    const msg = i.message;
    if (!msg || msg.author?.id !== this.#o.botId || (msg.webhook_id !== undefined && msg.webhook_id !== null)) return REFUSE.notCard;
    const row = this.#o.store.cardByMessage(msg.id);
    if (!row || i.channel_id !== row.channelId || msg.channel_id !== row.channelId) return REFUSE.notCard;
    if (row.approvalId !== approvalId) return REFUSE.tampered;
    if (row.state === "final") return REFUSE.decided;
    if (row.state !== "live") return row.state === "dead" ? REFUSE.dead : REFUSE.notCard;
    if (row.contentSha256 === null || sha256(typeof msg.content === "string" ? msg.content : "") !== row.contentSha256) return REFUSE.changed;
    const spec = row.spec;
    const q = spec.question;
    const proof = { actor_user_id: presser.id, message_id: msg.id, input_sha256: row.inputSha256 };
    const isModal = i.type === InteractionType.ModalSubmit;
    if (isModal !== (action === "m" || action === "k")) return REFUSE.tampered;
    switch (action) {
      case "a":
        return spec.kind === "permission" && spec.allow && nRaw === undefined ? { row, action, body: { behavior: "allow", ...proof } } : REFUSE.tampered;
      case "d":
        return spec.deny && nRaw === undefined ? { row, action, body: { behavior: "deny", ...proof } } : REFUSE.tampered;
      case "o": {
        const n = nRaw === undefined ? -1 : Number(nRaw);
        if (!q || q.multi || n < 0 || n >= q.labels.length) return REFUSE.tampered;
        return { row, action, body: { behavior: "allow", answers: { [q.text]: q.labels[n]! }, ...proof } };
      }
      case "s": {
        const vs = d.values;
        if (!q || !q.multi || nRaw !== undefined || !Array.isArray(vs) || vs.length === 0 || new Set(vs).size !== vs.length) return REFUSE.tampered;
        const idx = vs.map((v) => (/^\d{1,2}$/.test(v) ? Number(v) : -1));
        if (idx.some((n) => n < 0 || n >= q.labels.length)) return REFUSE.tampered;
        return { row, action, body: { behavior: "allow", answers: { [q.text]: idx.sort((x, y) => x - y).map((n) => q.labels[n]!) }, ...proof } };
      }
      case "x":
        return q && q.other && nRaw === undefined ? { row, action: "x" } : REFUSE.tampered;
      case "p":   // 危険の印の［許す…］（1 段目）: PIN の modal を開く
        return spec.kind === "permission" && spec.pin && nRaw === undefined ? { row, action: "p" } : REFUSE.tampered;
      case "k": {   // PIN の modal の送信（2 段目）。値は A18 に渡すだけ（照合・違えた数は Server）
        const v = d.components?.flatMap((r) => r.components ?? []).find((x) => x.type === ComponentType.TextInput && (x as { custom_id?: string }).custom_id === "pin");
        const value = v ? (v as { value?: unknown }).value : undefined;
        if (spec.kind !== "permission" || !spec.pin || nRaw !== undefined || typeof value !== "string" || value === "" || value.length > PIN_INPUT_MAX * 2) return REFUSE.tampered;
        return { row, action, body: { behavior: "allow", confirm: true, pin: value, ...proof } };
      }
      case "m": {
        const v = d.components?.[0]?.components?.[0];
        const value = v && v.type === ComponentType.TextInput && (v as { custom_id?: string }).custom_id === "answer" ? (v as { value?: unknown }).value : undefined;
        if (!q || !q.other || nRaw !== undefined || typeof value !== "string" || value.trim() === "" || value.length > ANSWER_MAX) return REFUSE.tampered;
        return { row, action, body: { behavior: "allow", answers: { [q.text]: value.trim() }, ...proof } };
      }
      default:
        return REFUSE.tampered;
    }
  }

  // INTERACTION_CREATE（ボタン・select・modal の送り）。3 秒の内に応える: 受けない物は押した人にだけ見える返事、受ける物は type 6
  async onInteraction(i: Interaction): Promise<void> {
    if (i.type !== InteractionType.MessageComponent && i.type !== InteractionType.ModalSubmit) return;
    if (this.#stopped) return void await this.#respond(i, ephemeral(REFUSE.notReady));
    const p = this.check(i);
    if (typeof p === "string") return void await this.#respond(i, ephemeral(p));
    if (p.action === "x") {
      const q = p.row.spec.question!;
      return void await this.#respond(i, {
        type: CallbackType.Modal,
        data: {
          custom_id: `${PREFIX}:m:${p.row.approvalId}`, title: "その他（自由入力）",
          components: [{ type: ComponentType.ActionRow, components: [{
            type: ComponentType.TextInput, custom_id: "answer", style: TextInputStyle.Paragraph,
            label: outletLine(q.text, MODAL_LABEL_MAX).text, required: true, max_length: ANSWER_MAX,
          }] }],
        },
      });
    }
    if (p.action === "p") {
      // 押した人にだけ見える modal（custom_id は承認の id だけ）。要点の欄は読むだけ（送られて来ても使わない）
      return void await this.#respond(i, {
        type: CallbackType.Modal,
        data: {
          custom_id: `${PREFIX}:k:${p.row.approvalId}`, title: "危険の印を許す（PIN）",
          components: [
            { type: ComponentType.ActionRow, components: [{
              type: ComponentType.TextInput, custom_id: "about", style: TextInputStyle.Paragraph, label: "許す物（読むだけ。書き換えても使わない）",
              required: false, value: p.row.spec.pin!.about, max_length: ANSWER_MAX,
            }] },
            { type: ComponentType.ActionRow, components: [{
              type: ComponentType.TextInput, custom_id: "pin", style: TextInputStyle.Short, label: "PIN（画面に出る。人に見られない所で）",
              required: true, min_length: PIN_INPUT_MIN, max_length: PIN_INPUT_MAX,
            }] },
          ],
        },
      });
    }
    if (!await this.#respond(i, { type: CallbackType.DeferredUpdateMessage })) return;
    const id = p.row.approvalId;
    if (!await this.#partsAlive(p.row)) return void await this.#followup(i, REFUSE.partsGone);
    try {
      const a = await this.#call<ApprovalView>("POST", `/api/approvals/${encodeURIComponent(id)}/decision`, "body" in p ? p.body : {});
      this.#chain(id, () => this.#finish(a));
    } catch (e) {
      if (e instanceof Disabled) {
        await this.#followup(i, "Discord は止めてあります（san discord on で開ける）。CLI で答えてください");
        return this.#disable();
      }
      if (e instanceof ApiError) {
        if (e.code === "already_decided") {
          await this.#followup(i, REFUSE.decided);
          const a = await this.#view(id).catch(() => null);
          if (a) this.#chain(id, () => this.#finish(a));
          return;
        }
        this.#o.log(`Discord の口: Server が押下を断った（${e.code}）`);
        if (e.code.startsWith("pin_")) {
          // PIN の断り（D8）: Server の文（残りの回数など。値は含まない）をそのまま。閉じた時は #右腕 に 1 行
          // 閉じた・違えたの #右腕 の 1 行は、Server の知らせ（notices）から流す（onNotice）
          return void await this.#followup(i, e.message);
        }
        return void await this.#followup(i, `Server が断りました（${e.code}）: ${e.message}`);
      }
      this.#o.log(`Discord の口: 押下を Server に届けられない（${why(e)}）`);
      await this.#followup(i, "Server に届きませんでした。もう一度押すか、CLI で答えてください");
    }
  }

  // #右腕 に 1 行（鳴らすかは表の出来事で）。投げない
  async #say(text: string, e: RingEvent): Promise<void> {
    await this.#post1(text, e).catch(() => undefined);
  }

  async #post1(text: string, e: RingEvent): Promise<void> {
    const hand = this.#o.places.hand;
    if (hand === null || !this.#o.places.inGuild(hand)) throw new Retry("#右腕 がまだ無い");
    await this.#o.rest.createMessage(hand, ringedFor(e, this.#o.ownerId, text));
  }

  // Server の知らせ（SSE の notice。Progress から）。PIN の物（kind 'pin'）・右腕の上限の物（kind 'hand'。D9b）・ターンの誤り・中断
  // （kind 'failed'・'interrupted'。D11）・札の送りで始まっていないターンの終わり（kind 'done' で hand_report が false。D11）・サインインの期限
  // （kind 'signin_expiry'。#22 の Webhook の代わり。D11）だけを #右腕 に 1 行:「本文 · セッション · 時刻」（PIN・上限・期限の本文は Server が作った物で、
  // PIN も違えた値も入らない。誤り・中断・終わりは本文（誤りの文・返事）を出さず決まった言葉 + プロジェクト · 題 + スレッドへのリンク）。送れなければ HOLD_MS まで送り直す
  onNotice(n: unknown): void {
    const v = n as { id?: unknown; kind?: unknown; handled?: unknown } | null;
    if (this.#stopped || !v || typeof v.id !== "string" || typeof v.kind !== "string" || !Object.hasOwn(NOTICE_RING, v.kind) || v.handled === true || this.#noticed.has(v.id)) return;
    const id = v.id;
    this.#noticed.add(id);
    if (this.#noticed.size > 1000) this.#noticed.delete(this.#noticed.values().next().value!);
    this.#chain(`notice:${id}`, () => this.#notice(id, HOLD_MS));
  }

  // 繋いだ（繋ぎ直した）時: 口が落ちていた間・SSE が切れていた間に出来た未処理の知らせ（SSE は知らせを出し直さない）。
  // NOTICE_CATCHUP_MS より古い物・出した印の在る物は出さない。新しい方から NOTICE_CATCHUP_MAX 件、残りは数だけ 1 行（鳴らさない）
  async #catchUpNotices(): Promise<void> {
    const inbox = await this.#call<{ waiting?: NoticeItem[]; info?: NoticeItem[] }>("GET", "/api/inbox");
    const open = [...(inbox.waiting ?? []), ...(inbox.info ?? [])]
      .filter((n) => ownNotice(n) && this.#now() - n.created_at <= NOTICE_CATCHUP_MS && !this.#o.store.posted(`notice:${n.id}`) && !this.#noticed.has(n.id))
      .sort((a, b) => b.created_at - a.created_at);
    const shown = open.slice(0, NOTICE_CATCHUP_MAX);
    for (const n of shown) {
      this.#noticed.add(n.id);
      this.#chain(`notice:${n.id}`, () => this.#notice(n.id, NOTICE_CATCHUP_MS, n));
    }
    const rest = open.slice(NOTICE_CATCHUP_MAX);
    if (rest.length > 0) {
      for (const n of rest) {
        this.#noticed.add(n.id);
        this.#o.store.markPosted(`notice:${n.id}`);
      }
      this.#chain("notice:rest", () => this.#say(`口が止まっていた間の知らせ ほか ${rest.length} 件は san inbox で`, "progress"));
    }
  }

  async #notice(id: string, maxAge: number, known?: NoticeItem): Promise<void> {
    if (this.#o.store.posted(`notice:${id}`)) return;
    let n = known;
    if (!n) {
      const inbox = await this.#call<{ waiting?: NoticeItem[]; info?: NoticeItem[] }>("GET", "/api/inbox");
      n = [...(inbox.waiting ?? []), ...(inbox.info ?? [])].find((x) => x.id === id);
    }
    if (!n || !ownNotice(n) || this.#now() - n.created_at > maxAge) return;
    const ring = NOTICE_RING[n.kind]!;
    const title = n.session ? outletLine(n.session.title, NAME_MAX).text.replace(/·/g, "･") : null;
    const project = n.session?.project ? outletLine(n.session.project.name, NAME_MAX).text.replace(/·/g, "･") : null;
    const th = n.session ? this.#o.store.thread(n.session.id) : null;
    const text = TURN_NOTICE[n.kind] !== undefined
      ? [`${TURN_NOTICE[n.kind]}: ${project ?? "?"} · ${title ?? "?"}`, `<t:${Math.floor(n.created_at / 1000)}:t>`].join(" · ") + (th ? ` → <#${th.threadId}>` : "")
      : [outletLine(n.body, 200).text, ...(title !== null ? [title] : []), `<t:${Math.floor(n.created_at / 1000)}:t>`].join(" · ");
    const first = this.#now();
    for (let k = 0; !this.#stopped; k++) {
      try {
        await this.#post1(text, ring);
        this.#o.store.markPosted(`notice:${id}`);
        return;
      } catch (e) {
        const retry = e instanceof Retry || (e instanceof DiscordHttpError && (e.status === 0 || e.status === 429 || e.status >= 500));
        if (!retry || this.#now() - first >= HOLD_MS) {
          this.#o.log(`Discord の口: 知らせを #右腕 に出せない（${why(e)}）。san inbox で見る`);
          return;
        }
        if (!await this.#sleep(Math.min(RETRY_MAX_MS, (this.#o.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(k, 10)))) return;
      }
    }
  }

  async #respond(i: Interaction, body: InteractionResponse): Promise<boolean> {
    try {
      await this.#o.rest.interactionCallback(i.id, i.token, body);
      return true;
    } catch (e) {
      this.#o.log(`Discord の口: 押下に応えられない（${why(e)}）`);
      return false;
    }
  }

  async #followup(i: Interaction, content: string): Promise<void> {
    await this.#o.rest.followup(i.application_id, i.token, { ...ephemeralBody(content) }).catch((e: unknown) => {
      this.#o.log(`Discord の口: 押した人に返せない（${why(e)}）`);
    });
  }
}

function ephemeralBody(content: string): MessageBody {
  return { content: outlet(content).text, flags: MessageFlag.Ephemeral, allowed_mentions: { parse: [] } };
}

// 押した人にだけ見える返事（type 4・ephemeral）
export function ephemeral(content: string): InteractionResponse {
  return { type: CallbackType.ChannelMessageWithSource, data: ephemeralBody(content) };
}

function clip2000(s: string): string {
  if (s.length <= PART_MAX) return s;
  const chars = [...s];
  return chars.slice(0, fit(chars, 0, PART_MAX - 2)).join("") + " …";
}

function isView(a: unknown): a is ApprovalView {
  const v = a as ApprovalView | null;
  return typeof v === "object" && v !== null && typeof v.id === "string" && typeof v.session_id === "string" && typeof v.status === "string"
    && typeof v.input_sha256 === "string" && typeof v.expires_at === "number" && (v.kind === "permission" || v.kind === "question");
}

function why(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
