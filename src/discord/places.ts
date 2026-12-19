// 置き場（docs/design/discord.md §1.1・§4 の「誰が作るか」「ほかの人・Bot」。D6）: 設定の guild の中に category `san`・`#右腕`・
// プロジェクトごとの text channel・channel ごとの webhook・セッションのスレッドを、無ければ作り、在れば使う。
// - 権限は category の上書きで渡す: @everyone は見えない・Bot は見る・書く・channel の管理・webhook の管理・スレッドの作成・オーナーは見る・書く。
//   中の channel にも同じ上書きを付ける（category と揃える）。サーバー全体の権限は足さない
// - 在るかは口の DB の id を先に見て、無ければ guild の一覧から名前（と親）で探す。webhook は Bot が作った物（token の在る物）だけ使う
// - 作った id は口の DB（webhook の token も。ログに出さない）
import { outlet } from "../outlet/outlet.ts";
import type { Rest } from "./rest.ts";
import type { Hook, PortStore } from "./store.ts";
import { ChannelType, Permission, type Channel, type PermissionOverwrite, type Snowflake } from "./types.ts";

export const CATEGORY_NAME = "san";
export const HAND_NAME = "右腕";
export const WEBHOOK_NAME = "san";
export const NAME_MAX = 100;                    // channel・スレッドの名前の上限
export const THREAD_ARCHIVE_MIN = 10080;        // スレッドが自動で閉じるまで（分。Discord の上限の 7 日）

export type PlacesRest = Pick<Rest, "guildChannels" | "createChannel" | "channelWebhooks" | "createWebhook" | "startThread">;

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

// Discord が text channel の名前に掛ける形（小文字・空白は -）に寄せる。比べる時も同じ形で
export function channelName(name: string): string {
  return [...name.trim().toLowerCase().replace(/\s+/g, "-")].slice(0, NAME_MAX).join("");
}

// 出す名前は出口を通す。伏せた所が在れば、名前を使わず決まった形にする（伏せる側）
function safeName(name: string, fallback: string): string {
  const r = outlet(name.replace(/[\r\n]+/g, " "), { max: NAME_MAX });
  return r.masked > 0 || r.text.trim() === "" ? fallback : r.text;
}

export function projectChannelName(p: { id: string; name: string }): string {
  return channelName(safeName(p.name, `project-${p.id.slice(-6)}`));
}

export function threadName(s: { id: string; title: string }): string {
  return [...safeName(s.title, `セッション ${s.id.slice(-6)}`)].slice(0, NAME_MAX).join("");
}

export type PlacesOptions = { rest: PlacesRest; store: PortStore; guildId: Snowflake; botId: Snowflake; ownerId: Snowflake; log: (l: string) => void };

export class Places {
  readonly #o: PlacesOptions;

  constructor(o: PlacesOptions) {
    this.#o = o;
  }

  #overwrites(): PermissionOverwrite[] {
    return overwrites(this.#o.guildId, this.#o.botId, this.#o.ownerId);
  }

  // 口の DB の id が一覧に在ればそれ、無ければ名前（と親）で探す。使っている id（ほかの置き場）は名前で拾わない
  #find(list: Channel[], key: string, type: number, name: string, parent: Snowflake | null): Channel | undefined {
    const { store } = this.#o;
    const id = store.place(key);
    const byId = id === null ? undefined : list.find((c) => c.id === id && c.type === type);
    if (byId) return byId;
    const free = (c: Channel): boolean => {
      const k = this.#takenBy(c.id);
      return k === null || k === key;
    };
    return list.find((c) => c.type === type && free(c) && channelName(c.name ?? "") === channelName(name) && (parent === null || c.parent_id === parent));
  }

  #takenBy(channelId: Snowflake): string | null {
    const r = this.#o.store.db.prepare("SELECT key FROM places WHERE channel_id = ?").get(channelId) as { key: string } | undefined;
    return r?.key ?? null;
  }

  async #ensure(list: Channel[], key: string, type: number, name: string, parent: Snowflake | null): Promise<Snowflake> {
    const { rest, store, guildId, log } = this.#o;
    const found = this.#find(list, key, type, name, parent);
    if (found) {
      store.setPlace(key, found.id);
      return found.id;
    }
    const made = await rest.createChannel(guildId, {
      name, type, permission_overwrites: this.#overwrites(), ...(parent === null ? {} : { parent_id: parent }),
    });
    list.push(made);
    store.setPlace(key, made.id);
    log(`Discord の口: ${type === ChannelType.GuildCategory ? "category" : "channel"} を作った（${key}）`);
    return made.id;
  }

  // category san と #右腕（口の起動の時）
  async ensureHome(list?: Channel[]): Promise<{ category: Snowflake; hand: Snowflake; list: Channel[] }> {
    const l = list ?? await this.#o.rest.guildChannels(this.#o.guildId);
    const category = await this.#ensure(l, "category", ChannelType.GuildCategory, CATEGORY_NAME, null);
    const hand = await this.#ensure(l, "hand", ChannelType.GuildText, HAND_NAME, category);
    return { category, hand, list: l };
  }

  // プロジェクトの channel（最初のセッションの時）。口の DB に在ればそれを使い、消えていれば使う時の 10003 で忘れて作り直す
  async ensureProject(p: { id: string; name: string }): Promise<Snowflake> {
    const key = `project:${p.id}`;
    const known = this.#o.store.place(key);
    if (known !== null) return known;
    const { category, list } = await this.ensureHome();
    return this.#ensure(list, key, ChannelType.GuildText, projectChannelName(p), category);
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
