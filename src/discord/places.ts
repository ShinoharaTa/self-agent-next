// 置き場（docs/design/discord.md §1.1・§4 の「誰が作るか」「ほかの人・Bot」。D6）: 設定の guild の中に category `san`・`#右腕`・
// プロジェクトごとの text channel・channel ごとの webhook・セッションのスレッドを、無ければ作り、在れば使う。
// - 権限は category の上書きで渡す: @everyone は見えない・Bot は見る・書く・channel の管理・webhook の管理・スレッドの作成・オーナーは見る・書く。
//   中の channel にも同じ上書きを付ける（category と揃える）。サーバー全体の権限は足さない
// - 在るかは口の DB の id（設定の guild の物だけ）を先に見て、無ければ guild の一覧から名前（と親）で探す。webhook は Bot が作った物（token の在る物）だけ
// - 使う前に、category と channel 自身の上書きで @everyone の VIEW_CHANNEL が deny かを確かめる。だめなら Unsafe を投げる（出さずに止まる）。
//   確かめるのは起動の時・置き場を使い始める時・以後 CHECK_EVERY_MS ごと（Progress が呼ぶ）
// - 口の DB の guild が設定と違えば、置き場・webhook・スレッドの覚えを全部忘れて作り直す（別の guild へ出さない）
import { outletLine } from "../outlet/outlet.ts";
import type { Rest } from "./rest.ts";
import type { Hook, PortStore } from "./store.ts";
import { ChannelType, Permission, type Channel, type PermissionOverwrite, type Snowflake } from "./types.ts";

export const CATEGORY_NAME = "san";
export const HAND_NAME = "右腕";
export const WEBHOOK_NAME = "san";
export const NAME_MAX = 100;                    // channel・スレッドの名前の上限
export const THREAD_ARCHIVE_MIN = 10080;        // スレッドが自動で閉じるまで（分。Discord の上限の 7 日）
export const CATEGORY_MAX = 50;                 // category の中の channel の上限（Discord）
export const CHECK_EVERY_MS = 10 * 60_000;      // 非公開かを確かめ直す間隔

export type PlacesRest = Pick<Rest, "guildChannels" | "guildRoles" | "createChannel" | "channelWebhooks" | "createWebhook" | "startThread">;

// 置き場が非公開でない（@everyone に見える）。出さずに止まる。home は category か #右腕 自身（その時は #右腕 に知らせない）
export class Unsafe extends Error {
  readonly home: boolean;
  constructor(message: string, home: boolean) {
    super(message);
    this.home = home;
  }
}
// category の中が上限に達した。そのプロジェクトの channel は作らない
export class CategoryFull extends Error {}

const bits = (...ps: bigint[]): string => ps.reduce((a, b) => a | b, 0n).toString();

// category と中の channel の上書き（§4。@everyone の役割の id は guild の id）
export function overwrites(guildId: Snowflake, botId: Snowflake, ownerId: Snowflake): PermissionOverwrite[] {
  const P = Permission;
  return [
    { id: guildId, type: 0, allow: "0", deny: bits(P.ViewChannel) },
    {
      id: botId, type: 1, deny: "0",
      allow: bits(P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.ManageChannels, P.ManageWebhooks, P.CreatePublicThreads, P.SendMessagesInThreads),
    },
    { id: ownerId, type: 1, deny: "0", allow: bits(P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.SendMessagesInThreads) },
  ];
}

// 見えるのが Bot・オーナー・Bot の管理の役割だけか（§4「ほかの人・Bot」「ほかの Bot の役割にも見せない」）。
// @everyone の VIEW_CHANNEL が deny で、VIEW_CHANNEL を allow された上書きがその 3 つだけなら null。ほかは理由の文。
// 上書きの欄が無い（応答に載っていない）時も「確かめられない」として止まる側
export function hiddenReason(c: Pick<Channel, "permission_overwrites">, o: { guildId: Snowflake; botId: Snowflake; ownerId: Snowflake; botRoleId?: Snowflake | null }): string | null {
  if (!Array.isArray(c.permission_overwrites)) return "上書きの欄が応答に無いので確かめられない";
  const v = Permission.ViewChannel;
  const has = (x: string | undefined, bit: bigint): boolean => {
    try {
      return (BigInt(x || "0") & bit) !== 0n;
    } catch {
      return true;   // 読めない値は見える側に数える
    }
  };
  const everyone = c.permission_overwrites.find((x) => x.id === o.guildId && Number(x.type) === 0);
  if (!everyone || !has(everyone.deny, v) || has(everyone.allow, v)) return "@everyone に見える（VIEW_CHANNEL の deny が無い）";
  const ok = new Set([o.botId, o.ownerId, ...(o.botRoleId ? [o.botRoleId] : [])]);
  const other = c.permission_overwrites.find((x) => x.id !== o.guildId && has(x.allow, v) && !ok.has(x.id));
  if (other) return `Bot とオーナーのほかに見える${Number(other.type) === 0 ? "役割" : "人"}が在る（VIEW_CHANNEL の allow）`;
  return null;
}

// Discord が text channel の名前に掛ける形に先に直す: 小文字・空白は -・使えない記号を落とす・- の続きは 1 つ・100 字
export function channelName(name: string): string {
  const n = name.trim().toLowerCase().replace(/\s+/g, "-")
    .replace(/[!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~　-〿！-／：-＠]/g, "")
    .replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  return [...n].slice(0, NAME_MAX).join("");
}

// プロジェクトの channel の名前。出口を通し、伏せた所が在る・空なら p-<id の頭>
export function projectChannelName(p: { id: string; name: string }): string {
  const r = outletLine(p.name, NAME_MAX);
  const n = r.masked > 0 || r.text === "(無題)" ? "" : channelName(r.text);
  return n === "" ? `p-${p.id.slice(0, 8)}` : n;
}

export function threadName(s: { id: string; title: string }): string {
  const r = outletLine(s.title, NAME_MAX);
  return r.masked > 0 ? `セッション ${s.id.slice(-6)}` : r.text;
}

export type PlacesOptions = { rest: PlacesRest; store: PortStore; guildId: Snowflake; botId: Snowflake; ownerId: Snowflake; log: (l: string) => void };

export class Places {
  readonly #o: PlacesOptions;
  readonly #checked = new Set<Snowflake>();   // この回で非公開を確かめた channel
  #botRole: Snowflake | null | undefined = undefined;

  constructor(o: PlacesOptions) {
    this.#o = o;
    if (o.store.useGuild(o.guildId)) o.log("Discord の口: 設定の guild が変わった。置き場の覚えを忘れて作り直す");
  }

  #overwrites(): PermissionOverwrite[] {
    return overwrites(this.#o.guildId, this.#o.botId, this.#o.ownerId);
  }

  #free(c: Channel, key: string): boolean {
    const k = this.#o.store.placeKeyOf(c.id);
    return k === null || k === key;
  }

  // 口の DB の id が一覧に在ればそれ、無ければ名前（と親）で探す。ほかの置き場の id は名前で拾わない
  #find(list: Channel[], key: string, type: number, name: string, parent: Snowflake | null): Channel | undefined {
    const { store, guildId } = this.#o;
    const id = store.place(key, guildId);
    const byId = id === null ? undefined : list.find((c) => c.id === id && c.type === type);
    if (byId) return byId;
    return list.find((c) => c.type === type && this.#free(c, key) && channelName(c.name ?? "") === channelName(name) && (parent === null || c.parent_id === parent));
  }

  #mustBeHidden(c: Channel, what: string, home: boolean): void {
    const why = hiddenReason(c, { guildId: this.#o.guildId, botId: this.#o.botId, ownerId: this.#o.ownerId, botRoleId: this.#botRole });
    if (why !== null) throw new Unsafe(`${what} が非公開と言えない: ${why}。進み具合とカードを出さずに止まる`, home);
    this.#checked.add(c.id);
  }

  // Bot の管理の役割（tags.bot_id が Bot の物）。引けなければ無し（見えてよい物が減るだけ = 止まる側）
  async #learnBotRole(): Promise<void> {
    if (this.#botRole !== undefined) return;
    try {
      const roles = await this.#o.rest.guildRoles(this.#o.guildId);
      this.#botRole = roles.find((r) => r.tags?.bot_id === this.#o.botId)?.id ?? null;
    } catch {
      this.#botRole = null;
    }
  }

  async #ensure(list: Channel[], key: string, type: number, name: string, parent: Snowflake | null, what: string): Promise<Snowflake> {
    const { rest, store, guildId, log } = this.#o;
    const found = this.#find(list, key, type, name, parent);
    if (found) {
      this.#mustBeHidden(found, what, key === "category" || key === "hand");
      store.setPlace(key, found.id, guildId);
      return found.id;
    }
    if (parent !== null && list.filter((c) => c.parent_id === parent).length >= CATEGORY_MAX) {
      throw new CategoryFull(`category ${CATEGORY_NAME} の中が ${CATEGORY_MAX} に達した`);
    }
    const made = await rest.createChannel(guildId, {
      name, type, permission_overwrites: this.#overwrites(), ...(parent === null ? {} : { parent_id: parent }),
    });
    list.push(made);
    this.#checked.add(made.id);
    store.setPlace(key, made.id, guildId);
    log(`Discord の口: ${type === ChannelType.GuildCategory ? "category" : "channel"} を作った（${key.split(":")[0]}）`);
    return made.id;
  }

  // category san と #右腕（口の起動の時）
  async ensureHome(list?: Channel[]): Promise<{ category: Snowflake; hand: Snowflake; list: Channel[] }> {
    await this.#learnBotRole();
    const l = list ?? await this.#o.rest.guildChannels(this.#o.guildId);
    const category = await this.#ensure(l, "category", ChannelType.GuildCategory, CATEGORY_NAME, null, `category ${CATEGORY_NAME}`);
    const hand = await this.#ensure(l, "hand", ChannelType.GuildText, HAND_NAME, category, `#${HAND_NAME}`);
    return { category, hand, list: l };
  }

  get hand(): Snowflake | null {
    return this.#o.store.place("hand", this.#o.guildId);
  }

  // 確かめ直す（CHECK_EVERY_MS ごと）: category・#右腕・覚えている channel の全部が非公開か。消えた物は覚えを忘れる
  async recheck(): Promise<void> {
    const { store, guildId } = this.#o;
    const list = await this.#o.rest.guildChannels(guildId);
    this.#checked.clear();
    await this.ensureHome(list);
    for (const id of store.placeIds()) {
      const c = list.find((x) => x.id === id);
      if (!c) {
        store.forgetChannel(id);
        continue;
      }
      if (store.placeIn(id, guildId)) this.#mustBeHidden(c, `channel #${c.name ?? id}`, false);
    }
  }

  // プロジェクトの channel（最初のセッションの時）。口の DB に在り、この回で確かめた物はそのまま使う。
  // 消えていれば使う時の 10003 で忘れて作り直す
  async ensureProject(p: { id: string; name: string }): Promise<Snowflake> {
    const { store, guildId } = this.#o;
    const key = `project:${p.id}`;
    const known = store.place(key, guildId);
    if (known !== null && this.#checked.has(known)) return known;
    const { category, list } = await this.ensureHome();
    let name = projectChannelName(p);
    // 同じ名前の channel をほかの置き場（ほかのプロジェクト・#右腕）が使っていれば、p-<id の頭> を付ける
    const clash = list.some((c) => c.parent_id === category && channelName(c.name ?? "") === name && !this.#free(c, key))
      || name === channelName(HAND_NAME);
    if (clash) name = [...`${name}-p-${p.id.slice(0, 8)}`].slice(0, NAME_MAX).join("");
    return this.#ensure(list, key, ChannelType.GuildText, name, category, `channel #${name}`);
  }

  // 送る直前: channel が設定の guild の置き場か（口の DB の覚えで）
  inGuild(channelId: Snowflake): boolean {
    return this.#o.store.placeIn(channelId, this.#o.guildId);
  }

  // channel の webhook。Bot が作った物（token の在る物）で名前が san の物を使い、無ければ作る
  async ensureHook(channelId: Snowflake): Promise<Hook> {
    const { rest, store, log } = this.#o;
    const known = store.hook(channelId);
    if (known) return known;
    const mine = (await rest.channelWebhooks(channelId)).find((w) => w.name === WEBHOOK_NAME && typeof w.token === "string" && w.token !== "");
    const w = mine ?? await rest.createWebhook(channelId, { name: WEBHOOK_NAME });
    if (typeof w.token !== "string" || w.token === "") throw new Error("webhook の token が返らない");
    const hook = { channelId, webhookId: w.id, token: w.token };
    store.setHook(hook);
    if (!mine) log("Discord の口: webhook を作った");
    return hook;
  }

  // セッションのスレッド（Bot が作る。投稿に付けない公開のスレッド。category が非公開なので見えるのはオーナーと Bot）
  async ensureThread(channelId: Snowflake, s: { id: string; title: string }): Promise<{ threadId: Snowflake; created: boolean }> {
    const { rest, store } = this.#o;
    const known = store.thread(s.id);
    if (known && known.channelId === channelId) return { threadId: known.threadId, created: false };
    const th = await rest.startThread(channelId, { name: threadName(s), type: ChannelType.PublicThread, auto_archive_duration: THREAD_ARCHIVE_MIN });
    store.setThread(s.id, channelId, th.id);
    return { threadId: th.id, created: true };
  }
}
