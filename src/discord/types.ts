// Discord の口の境界の型（docs/design/discord.md §1・§4・§8 の D3）。口の中身が使う物だけを、要る分の欄だけで書く。
// id（snowflake）は文字列のまま扱う。Discord の API の版は v10、Gateway は JSON（圧縮なし）。

export type Snowflake = string;

// ---- Gateway ----

// op の番号（Gateway の opcodes のうち使う物）
export const Op = {
  Dispatch: 0,
  Heartbeat: 1,
  Identify: 2,
  Resume: 6,
  Reconnect: 7,
  InvalidSession: 9,
  Hello: 10,
  HeartbeatAck: 11,
} as const;
export type OpCode = (typeof Op)[keyof typeof Op];

// intents（§0.4・§1.1）: 要る物だけ。サーバーの channel（押下の INTERACTION_CREATE は intents が無くても届く）と、
// オーナーの発言を右腕に渡すための発言（GUILD_MESSAGES と特権の MESSAGE_CONTENT。D9a。Developer Portal で点ける）。DM は受けない。
export const Intent = {
  Guilds: 1 << 0,
  GuildMessages: 1 << 9,
  MessageContent: 1 << 15,
} as const;
export const INTENTS = Intent.Guilds | Intent.GuildMessages | Intent.MessageContent;

// Gateway の 1 通
export type GatewayPayload = { op: number; d: unknown; s?: number | null; t?: string | null };

export type Hello = { heartbeat_interval: number };

export type Identify = {
  token: string;
  intents: number;
  properties: { os: string; browser: string; device: string };
};

export type Resume = { token: string; session_id: string; seq: number };

// dispatch の事象のうち使う物（名前 → d の型）
export type User = { id: Snowflake; username: string; bot?: boolean };
export type Ready = { v: number; user: User; session_id: string; resume_gateway_url: string; guilds: { id: Snowflake; unavailable?: boolean }[]; application?: { id: Snowflake } };
export type GuildCreate = { id: Snowflake; name?: string; channels?: Channel[]; threads?: Channel[] };
export type MessageCreate = Message & { guild_id?: Snowflake };

export type DispatchMap = {
  READY: Ready;
  RESUMED: Record<string, never> | null;
  GUILD_CREATE: GuildCreate;
  MESSAGE_CREATE: MessageCreate;
  INTERACTION_CREATE: Interaction;
};
export type DispatchName = keyof DispatchMap;

// 口が受け取る事象。使わない事象も t と d のまま渡る（読み手が捨てる）
export type Dispatch = { [K in DispatchName]: { t: K; d: DispatchMap[K] } }[DispatchName] | { t: string; d: unknown };

// close の番号（Gateway の close codes）。やり直せない物は止まって誤りを出す
export const Close = {
  UnknownError: 4000,
  UnknownOpcode: 4001,
  DecodeError: 4002,
  NotAuthenticated: 4003,
  AuthenticationFailed: 4004,
  AlreadyAuthenticated: 4005,
  InvalidSeq: 4007,
  RateLimited: 4008,
  SessionTimedOut: 4009,
  InvalidShard: 4010,
  ShardingRequired: 4011,
  InvalidApiVersion: 4012,
  InvalidIntents: 4013,
  DisallowedIntents: 4014,
} as const;

// GET /gateway/bot
export type GatewayBot = { url: string; shards: number; session_start_limit: { total: number; remaining: number; reset_after: number; max_concurrency: number } };

// ---- REST の物 ----

export const ChannelType = { GuildText: 0, GuildCategory: 4, PublicThread: 11, PrivateThread: 12 } as const;

export type Channel = { id: Snowflake; type: number; guild_id?: Snowflake; name?: string; parent_id?: Snowflake | null; permission_overwrites?: PermissionOverwrite[] };

// 役割（使う欄だけ。Bot の管理の役割は tags.bot_id が在る）
export type Role = { id: Snowflake; name?: string; tags?: { bot_id?: Snowflake } };

// 権限の上書き（type 0 = 役割・1 = 人）。allow・deny は権限の bit の 10 進の文字列
export type PermissionOverwrite = { id: Snowflake; type: 0 | 1; allow: string; deny: string };

// 権限の bit のうち使う物（§4 の「誰が作るか」: channel の管理・webhook の管理・スレッドの作成・書く）
export const Permission = {
  ManageChannels: 1n << 4n,
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  ReadMessageHistory: 1n << 16n,
  ManageWebhooks: 1n << 29n,
  CreatePublicThreads: 1n << 35n,
  SendMessagesInThreads: 1n << 38n,
} as const;

export type AllowedMentions = { parse?: ("users" | "roles" | "everyone")[]; users?: Snowflake[]; roles?: Snowflake[]; replied_user?: boolean };

// 投稿の type のうち受ける物（オーナーの発言）
export const MessageType = { Default: 0, Reply: 19 } as const;

// 投稿の flags のうち使う物
export const MessageFlag = { SuppressEmbeds: 1 << 2, Ephemeral: 1 << 6, SuppressNotifications: 1 << 12 } as const;

export type Message = {
  id: Snowflake;
  channel_id: Snowflake;
  author: User;
  content: string;
  type?: number;                     // 0 = 普通・19 = 返信（ほかは system の投稿）
  timestamp?: string;                // 投稿の時刻（ISO 8601。古い発言を捨てる。D9b）
  attachments?: { id: Snowflake }[];
  sticker_items?: unknown[];
  webhook_id?: Snowflake;
  components?: ActionRow[];
  flags?: number;
};

// 投稿・編集・webhook の実行・interaction の応答の本文（使う欄だけ）
export type MessageBody = {
  content?: string;
  components?: ActionRow[];
  allowed_mentions?: AllowedMentions;
  flags?: number;
};
// 投稿の作成（nonce + enforce_nonce で、同じ nonce の送り直しは同じ投稿が返る。D7 のカード）
export type CreateMessageBody = MessageBody & { nonce?: string; enforce_nonce?: boolean };
export type WebhookBody = MessageBody & { username?: string; avatar_url?: string; nonce?: string; enforce_nonce?: boolean };

// REST の誤りの code のうち見分ける物
export const ErrorCode = { UnknownChannel: 10003, UnknownMessage: 10008, UnknownWebhook: 10015 } as const;

export type CreateChannelBody = { name: string; type?: number; parent_id?: Snowflake; topic?: string; permission_overwrites?: PermissionOverwrite[] };
export type StartThreadBody = { name: string; type?: number; auto_archive_duration?: 60 | 1440 | 4320 | 10080 };
export type Webhook = { id: Snowflake; token?: string; channel_id: Snowflake | null; name: string | null };

// ---- 部品（行・ボタン・modal） ----

export const ComponentType = { ActionRow: 1, Button: 2, StringSelect: 3, TextInput: 4 } as const;
export const ButtonStyle = { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 } as const;
export const TextInputStyle = { Short: 1, Paragraph: 2 } as const;

export type Button = { type: 2; style: number; label?: string; custom_id?: string; url?: string; disabled?: boolean };
export type SelectOption = { label: string; value: string; description?: string };
export type StringSelect = { type: 3; custom_id: string; options: SelectOption[]; min_values?: number; max_values?: number; placeholder?: string; disabled?: boolean };
export type TextInput = { type: 4; custom_id: string; style: number; label: string; min_length?: number; max_length?: number; required?: boolean; value?: string; placeholder?: string };
export type ActionRow = { type: 1; components: (Button | StringSelect | TextInput)[] };
export type Modal = { custom_id: string; title: string; components: ActionRow[] };

// ---- interaction ----

export const InteractionType = { Ping: 1, ApplicationCommand: 2, MessageComponent: 3, Autocomplete: 4, ModalSubmit: 5 } as const;

// slash command（D11 の /san）。guild の command だけ（global にしない）。使う欄だけ
export const CommandOptionType = { SubCommand: 1, String: 3 } as const;
export type CommandOption = {
  type: number; name: string; description: string; required?: boolean; autocomplete?: boolean;
  min_length?: number; max_length?: number; options?: CommandOption[];
};
export type ApplicationCommand = {
  id?: Snowflake; type?: number; name: string; description: string; options?: CommandOption[];
  default_member_permissions?: string | null; dm_permission?: boolean; contexts?: number[] | null;
};
// interaction の data の options（押された・打たれた値）。focused は autocomplete の打っている欄
export type InteractionOption = { type: number; name: string; value?: string | number | boolean; focused?: boolean; options?: InteractionOption[] };
export type AutocompleteChoice = { name: string; value: string };

export type Interaction = {
  id: Snowflake;
  application_id: Snowflake;
  type: number;
  token: string;
  guild_id?: Snowflake;
  channel_id?: Snowflake;
  member?: { user: User };
  user?: User;
  message?: Message;
  data?: { custom_id?: string; component_type?: number; values?: string[]; components?: ActionRow[]; id?: Snowflake; name?: string; type?: number; options?: InteractionOption[]; guild_id?: Snowflake };
};

// 応答の type（§3.3 の 5: 押したら type 6 で即応答）
export const CallbackType = {
  ChannelMessageWithSource: 4,
  DeferredChannelMessageWithSource: 5,
  DeferredUpdateMessage: 6,
  UpdateMessage: 7,
  AutocompleteResult: 8,
  Modal: 9,
} as const;

export type InteractionResponse =
  | { type: 4 | 7; data: MessageBody }
  | { type: 5 | 6; data?: { flags?: number } }
  | { type: 8; data: { choices: AutocompleteChoice[] } }
  | { type: 9; data: Modal };

// REST の誤りの本文（JSON の誤り）
export type ApiErrorBody = { code?: number; message?: string; retry_after?: number; global?: boolean };
