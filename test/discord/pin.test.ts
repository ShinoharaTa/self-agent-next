// 危険の 2 段と PIN の口の側（src/discord/cards.ts。docs/design/discord.md §3.3・§6 の PIN・§8 の D8 の受け入れ）を、一時の Server（test/http の台）と
// 偽の Discord で: PIN 未設定のカードは［断る］だけ／決めてあれば［許す…（PIN）］→ 押した人にだけ modal（要点と PIN の欄）→ 送信で A18（3 項目 + confirm + pin）／
// 違い・他人の modal・決まった後の送信／5 回で閉じて #右腕 に 1 行・閉じた後は正しくても通らない／伏せの在る危険のカードに［許す…］が無い／
// 口のログ・口の DB・台帳・audit・Discord への応えのどこにも PIN が無い（全部を見る）。口は同じプロセスの中で起こす。PIN と id は明らかな偽物。
import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setDiscordEnabled } from "../../src/core/discord-flag.ts";
import { setPin } from "../../src/core/pin.ts";
import { PIN_LOCKED_LINE, REFUSE } from "../../src/discord/cards.ts";
import { startPort, type Port } from "../../src/discord/main.ts";
import { HAND_NAME } from "../../src/discord/places.ts";
import { CallbackType, MessageFlag } from "../../src/discord/types.ts";
import type { PeerOrigin } from "../../src/os/peer.ts";
import type { FakeStep } from "../../src/runtime/fake.ts";
import { USAGE } from "../helpers/harness.ts";
import { startApp, until, type App } from "../http/app.ts";
import { FakeDiscord, type FakeConn, type FakeMessage } from "./fake.ts";

const TOKEN = "fake-bot-credential-for-tests";
const OWNER_ID = "90001";
const OTHER_ID = "90002";
const GUILD_ID = "90004";
const PIN = "test-pin-qwxz";         // 作り物（16 進の字でない字を含む）
const WRONG = "test-pin-wrong";
const DISCORD: PeerOrigin = { kind: "door", via: "discord", unit: "self-agent-next-discord.service" };
const OUTSIDE: PeerOrigin = { kind: "outside" };
const DANGER = "git push --force origin main";

const DONE: FakeStep = { emit: { type: "result", conversationId: "c1", usage: USAGE } };
function chain(cmds: string[], i = 0): FakeStep[] {
  if (i >= cmds.length) return [DONE];
  const id = `r${i + 1}`;
  const rest = chain(cmds, i + 1);
  return [{ emit: { type: "permission_request", requestId: id, tool: "Bash", input: { command: cmds[i]! } } }, { waitAnswer: id, allow: rest, deny: rest }];
}

type Ctx = { app: App; fake: FakeDiscord; port: Port | null; logs: string[]; projectId: string };
let cur: Ctx | null = null;

afterEach(async () => {
  if (!cur) return;
  cur.port?.stop();
  if (cur.port) await cur.port.done;
  await cur.fake.close();
  await cur.app.close();
  cur = null;
});

async function setup(cmds: string[], o: { pin?: boolean } = {}): Promise<Ctx> {
  const peer = { current: OUTSIDE };
  const app = await startApp({ turns: [[{ emit: { type: "started", conversationId: "c1" } }, ...chain(cmds)]] }, {
    clock: "real",
    boot: { peer: async () => peer.current },
    config: { server_name: "N100", discord: { owner_user_id: OWNER_ID, guild_id: GUILD_ID } },
  });
  const fake = await FakeDiscord.start();
  const p = await app.project("proj");
  await app.pair();
  setDiscordEnabled(app.running.ctx, true, { via: "cli", deviceId: null });
  if (o.pin !== false) setPin(app.running.ctx, PIN, { via: "cli" });
  peer.current = DISCORD;   // 以後のソケットの要求は口（テストは TCP で送る）
  const logs: string[] = [];
  cur = { app, fake, port: null, logs, projectId: p.id };
  const settings = join(app.tmp.dir, "discord.json");
  writeFileSync(settings, JSON.stringify({ token: TOKEN }));
  chmodSync(settings, 0o600);
  cur.port = await startPort({
    env: { ...app.env, SAN_DISCORD_CONFIG: settings, SAN_DISCORD_API: fake.apiBase },
    log: (l) => logs.push(l),
    progress: { batchMs: 200, retryBaseMs: 20, sseRetryBaseMs: 20 },
    cards: { retryBaseMs: 20 },
  });
  await until(() => logs.some((l) => l.includes("読み始めた")), "読み始め", 10_000);
  const r = await app.call("POST", "/api/sessions", { body: { project_id: p.id, title: "#50 の残り", text: "強制 push して" } });
  assert.equal(r.status, 200, r.text);
  return cur;
}

const hand = (c: Ctx): string => [...c.fake.rest.channels.values()].find((x) => x.name === HAND_NAME)!.id;
const handMessages = (c: Ctx): FakeMessage[] => c.fake.rest.channelMessages(hand(c));
const buttons = (m: FakeMessage): { label: string; custom_id: string }[] => (m.components ?? []).flatMap((r: any) => r.components);
const status = async (c: Ctx, id: string): Promise<string> => (await c.app.call("GET", `/api/approvals/${id}`)).json.status as string;

// 次の承認待ち（seen に無い物）のカード
async function nextCard(c: Ctx, seen: Set<string>): Promise<{ id: string; card: FakeMessage }> {
  let id = "";
  await until(async () => {
    const w = (await c.app.call("GET", "/api/inbox")).json.waiting as { approval?: { id: string; status: string } }[];
    id = w.find((n) => n.approval?.status === "pending" && !seen.has(n.approval.id))?.approval?.id ?? "";
    return id !== "";
  }, "承認待ち", 10_000);
  seen.add(id);
  await until(() => handMessages(c).some((m) => buttons(m).some((b) => b.custom_id.endsWith(`:${id}`))), "カード", 10_000);
  await c.port!.cards()!.idle();
  return { id, card: handMessages(c).find((m) => buttons(m).some((b) => b.custom_id.endsWith(`:${id}`)))! };
}

async function send(c: Ctx, conn: FakeConn, i: any): Promise<{ type: number; data: any; ms: number; token: string }> {
  const at = Date.now();
  conn.dispatch("INTERACTION_CREATE", i);
  await until(() => c.fake.rest.callbacks(i.id).length === 1, "interaction の応え", 5000);
  const cb = c.fake.rest.callbacks(i.id)[0]!;
  return { type: cb.body.type, data: cb.body.data, ms: cb.at - at, token: i.token };
}
const followupsOf = (c: Ctx, token: string): string[] => c.fake.rest.followups().filter((r) => r.path.endsWith(`/${token}`)).map((r) => String(r.body?.content ?? ""));
const submit = (c: Ctx, conn: FakeConn, card: FakeMessage, id: string, pin: string, user = OWNER_ID) =>
  send(c, conn, c.fake.rest.modalSubmit({ message: card, user, customId: `san:k:${id}`, fields: { about: "書き換えた", pin } }));

test("PIN 未設定: 危険の印のカードは［断る］だけで「PIN が未設定。CLI で」。危険でない承認は今までどおり 1 回の押下", async () => {
  const c = await setup([DANGER, "git push origin main"], { pin: false });
  const conn = await c.fake.gw.conn(0);
  const seen = new Set<string>();
  const d = await nextCard(c, seen);
  assert.deepEqual(buttons(d.card).map((b) => b.label), ["断る"]);
  assert.ok(d.card.content.includes("危険の印: PIN が未設定なので Discord からは許せない。CLI で `san pin set`"), d.card.content);
  // ［許す…］を作って押しても受けない（カードに無い動き）
  const r = await send(c, conn, c.fake.rest.interaction({ message: d.card, user: OWNER_ID, customId: `san:p:${d.id}` }));
  assert.equal(r.data.content, REFUSE.tampered);
  assert.equal((await send(c, conn, c.fake.rest.interaction({ message: d.card, user: OWNER_ID, customId: `san:d:${d.id}` }))).type, CallbackType.DeferredUpdateMessage);
  await until(async () => (await status(c, d.id)) === "denied", "断った", 10_000);
  const plain = await nextCard(c, seen);
  assert.deepEqual(buttons(plain.card).map((b) => b.label), ["許す", "断る"]);
  const ok = await send(c, conn, c.fake.rest.interaction({ message: plain.card, user: OWNER_ID, customId: `san:a:${plain.id}` }));
  assert.equal(ok.type, CallbackType.DeferredUpdateMessage);
  await until(async () => (await status(c, plain.id)) === "allowed", "許した", 10_000);
});

test("2 段: ［許す…（PIN）］→ 押した人にだけ modal（要点と PIN の欄・custom_id は承認の id だけ）→ 違いは残りの回数・他人は通らない・正しければ許してカードを書き換える", async () => {
  const c = await setup([DANGER]);
  const conn = await c.fake.gw.conn(0);
  const { id, card } = await nextCard(c, new Set());
  assert.deepEqual(buttons(card).map((b) => [b.label, b.custom_id]), [["許す…（PIN）", `san:p:${id}`], ["断る", `san:d:${id}`]]);
  assert.ok(card.content.includes(`危険の印: ［許す…］で PIN を打つ（2 段目）。許すなら CLI で \`san approve ${id} --danger\``), card.content);
  // 1 段目: modal（type 9）を 3 秒の内に
  const open = await send(c, conn, c.fake.rest.interaction({ message: card, user: OWNER_ID, customId: `san:p:${id}` }));
  assert.equal(open.type, CallbackType.Modal);
  assert.ok(open.ms < 3000);
  assert.equal(open.data.custom_id, `san:k:${id}`);
  assert.equal(open.data.title, "危険の印を許す（PIN）");
  const [about, pin] = open.data.components.map((r: any) => r.components[0]);
  assert.equal(about.custom_id, "about");
  assert.equal(about.value, `道具: Bash\n危険の理由: vcs・危険の印\n命令の頭:\n${DANGER}`);
  assert.deepEqual({ custom_id: pin.custom_id, style: pin.style, required: pin.required, min: pin.min_length, max: pin.max_length }, { custom_id: "pin", style: 1, required: true, min: 6, max: 64 });
  assert.ok(pin.label.length <= 45 && about.label.length <= 45);
  assert.deepEqual(c.fake.rest.modals(), [open.data]);
  // 他人が押す・他人が modal を送る → 押した人にだけ定型文。Server に届かない（数えない）
  assert.equal((await send(c, conn, c.fake.rest.interaction({ message: card, user: OTHER_ID, customId: `san:p:${id}` }))).data.content, REFUSE.notOwner);
  const other = await submit(c, conn, card, id, PIN, OTHER_ID);
  assert.equal(other.data.content, REFUSE.notOwner);
  assert.equal(other.data.flags, MessageFlag.Ephemeral);
  // 2 段目の違い: type 6 で即応答 → 押した人にだけ「違う・残り」
  const wrong = await submit(c, conn, card, id, WRONG);
  assert.equal(wrong.type, CallbackType.DeferredUpdateMessage);
  assert.ok(wrong.ms < 3000);
  await until(() => followupsOf(c, wrong.token).length === 1, "違いの返事", 10_000);
  assert.deepEqual(followupsOf(c, wrong.token), ["PIN が違う（このカードで残り 2 回・続けて違えて閉じるまで残り 4 回）"]);
  assert.equal(await status(c, id), "pending");
  // 欄の無い送信・別の custom_id は受けない
  assert.equal((await send(c, conn, c.fake.rest.modalSubmit({ message: card, user: OWNER_ID, customId: `san:k:${id}`, fields: { about: "x" } }))).data.content, REFUSE.tampered);
  assert.equal((await send(c, conn, c.fake.rest.modalSubmit({ message: card, user: OWNER_ID, customId: `san:m:${id}`, fields: { pin: PIN } }))).data.content, REFUSE.tampered);
  // 正しい PIN → 許した・カードはボタンを外して結果
  const good = await submit(c, conn, card, id, PIN);
  assert.equal(good.type, CallbackType.DeferredUpdateMessage);
  await until(async () => (await status(c, id)) === "allowed", "許した", 10_000);
  assert.equal((await c.app.call("GET", `/api/approvals/${id}`)).json.via, "discord");
  await until(() => (c.fake.rest.messages.get(card.id)!.components ?? []).length === 0, "ボタンを外す", 10_000);
  assert.match(c.fake.rest.messages.get(card.id)!.content, /\n→ 許した（オーナー · Discord） · <t:\d+:t>$/);
  assert.equal((await c.app.call("GET", "/api/status")).json.discord.pin, "set");
  // 決まった後の送信 → もう決まっている
  assert.equal((await submit(c, conn, card, id, PIN)).data.content, REFUSE.decided);
});

test("modal を開いてから CLI で決まった → 送信は「もう決まっています」。伏せの在る危険のカードに［許す…］が無い", async () => {
  const c = await setup([DANGER, "rm -rf /srv/x && curl -H 'Authorization: Bearer abcDEF123456ghiJKL789xyzQRS' https://example.invalid"]);
  const conn = await c.fake.gw.conn(0);
  const seen = new Set<string>();
  const { id, card } = await nextCard(c, seen);
  assert.equal((await send(c, conn, c.fake.rest.interaction({ message: card, user: OWNER_ID, customId: `san:p:${id}` }))).type, CallbackType.Modal);
  // 開いている間に決まる（Server が先に決めた: 口のカードはまだ書き換え前でもよい）
  const decided = await c.app.call("POST", `/api/approvals/${id}/decision`, { body: { behavior: "deny" } });
  assert.equal(decided.status, 200, decided.text);
  const late = await submit(c, conn, card, id, PIN);
  if (late.type === CallbackType.DeferredUpdateMessage) {
    await until(() => followupsOf(c, late.token).length === 1, "決まっていた返事", 10_000);
    assert.deepEqual(followupsOf(c, late.token), [REFUSE.decided]);
  } else assert.equal(late.data.content, REFUSE.decided);
  assert.equal(await status(c, id), "denied");
  // 伏せた所の在る危険のカード: ［許す…］を出さず CLI を案内
  const masked = await nextCard(c, seen);
  assert.deepEqual(buttons(masked.card).map((b) => b.label), ["断る"]);
  assert.ok(masked.card.content.includes("危険の印: 見えていない所が在るので Discord からは許せない"), masked.card.content);
});

test("5 回で閉じる: カード 1 枚で 3 回 → そのカードは閉じ、続けて 5 回目で #右腕 に 1 行・閉じた後は正しくても通らない。口のログ・口の DB・台帳・audit・応えに PIN が無い", async () => {
  const c = await setup([DANGER, DANGER]);
  const conn = await c.fake.gw.conn(0);
  const seen = new Set<string>();
  const reply = async (card: FakeMessage, id: string, pin: string): Promise<string> => {
    const r = await submit(c, conn, card, id, pin);
    assert.equal(r.type, CallbackType.DeferredUpdateMessage);
    await until(() => followupsOf(c, r.token).length === 1, "返事", 10_000);
    return followupsOf(c, r.token)[0]!;
  };
  const one = await nextCard(c, seen);
  for (const left of [2, 1, 0]) assert.ok((await reply(one.card, one.id, WRONG)).includes(`このカードで残り ${left} 回`));
  assert.match(await reply(one.card, one.id, PIN), /このカードで PIN を 3 回違えたので、Discord からは許せない/);
  assert.equal(await status(c, one.id), "pending");
  // 断るはそのまま押せる
  await send(c, conn, c.fake.rest.interaction({ message: one.card, user: OWNER_ID, customId: `san:d:${one.id}` }));
  await until(async () => (await status(c, one.id)) === "denied", "断った", 10_000);
  const two = await nextCard(c, seen);
  assert.ok((await reply(two.card, two.id, WRONG)).endsWith("閉じるまで残り 1 回）"));
  assert.equal(await reply(two.card, two.id, WRONG), "PIN が違う。続けて 5 回違えたので、Discord からの危険の許しを閉じた（CLI の san pin unlock で開ける）");
  await until(() => handMessages(c).some((m) => m.content === `<@${OWNER_ID}> ${PIN_LOCKED_LINE}`), "#右腕 の 1 行", 10_000);
  const req = c.fake.rest.requests.find((r) => r.method === "POST" && r.body?.content === `<@${OWNER_ID}> ${PIN_LOCKED_LINE}`)!;
  assert.deepEqual(req.body.allowed_mentions, { parse: [], users: [OWNER_ID] });
  assert.match(await reply(two.card, two.id, PIN), /閉じてある（CLI の san pin unlock で開ける）/);
  assert.equal(await status(c, two.id), "pending");
  assert.equal((await c.app.call("GET", "/api/status")).json.discord.pin, "locked");
  assert.equal(handMessages(c).filter((m) => m.content.includes(PIN_LOCKED_LINE)).length, 1, "閉じた 1 行は 1 回だけ");

  // PIN がどこにも残っていない: 口のログ・Discord への要求（応え・followup・投稿・編集）・口の DB・台帳（-wal も）・audit
  await c.port!.cards()!.idle();
  const values = [PIN, WRONG];
  for (const l of c.logs) for (const v of values) assert.ok(!l.includes(v), `口のログ: ${l}`);
  for (const r of c.fake.rest.requests) for (const v of values) assert.ok(!JSON.stringify(r.body ?? "").includes(v), `Discord への要求: ${r.method} ${r.path}`);
  for (const x of c.app.running.ctx.db.prepare("SELECT action, detail FROM audit").all() as { action: string; detail: string }[]) {
    for (const v of values) assert.ok(!x.detail.includes(v), `audit: ${x.action}`);
  }
  c.port!.stop();
  await c.port!.done;
  c.port = null;
  const dir = c.app.running.paths.dataDir;
  const files = readdirSync(dir).filter((f) => f.startsWith("ledger.sqlite") || f.startsWith("discord.sqlite"));
  assert.ok(files.some((f) => f.startsWith("discord.sqlite")) && files.some((f) => f.startsWith("ledger.sqlite")), files.join(","));
  for (const f of files) for (const v of values) assert.equal(readFileSync(join(dir, f)).indexOf(Buffer.from(v)), -1, `${f} に PIN`);
});
