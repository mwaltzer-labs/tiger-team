import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isValidUrl } from "./schema.ts";

const packetSchema = Schema.Struct({
  op: Schema.Int,
  s: Schema.optional(Schema.NullOr(Schema.Int)),
  t: Schema.optional(Schema.NullOr(Schema.String)),
  d: Schema.optional(Schema.Unknown),
});

const helloSchema = Schema.Struct({ heartbeat_interval: Schema.Finite.check(Schema.isGreaterThan(0)) });

const readySchema = Schema.Struct({
  session_id: Schema.String,
  resume_gateway_url: Schema.String.check(Schema.isMinLength(1), Schema.makeFilter(isValidUrl)),
  user: Schema.Struct({ id: Schema.String }),
});

export const GATEWAY_INTENTS = 1 | 512 | 4096 | 32768;

const roleSchema = Schema.Struct({ id: Schema.String, managed: Schema.Boolean, tags: Schema.optional(Schema.Struct({ bot_id: Schema.optional(Schema.String) })) });

const guildSchema = Schema.Struct({ id: Schema.String, roles: Schema.optional(Schema.Array(roleSchema)) });

const roleEventSchema = Schema.Struct({ guild_id: Schema.String, role: roleSchema });

const roleDeleteSchema = Schema.Struct({ guild_id: Schema.String, role_id: Schema.String });

const messageSchema = Schema.Struct({
  id: Schema.String, guild_id: Schema.optional(Schema.String), channel_id: Schema.String, content: Schema.String, type: Schema.optional(Schema.Int),
  author: Schema.Struct({ id: Schema.String, username: Schema.String, global_name: Schema.optional(Schema.NullOr(Schema.String)), bot: Schema.optional(Schema.Boolean) }),
  member: Schema.optional(Schema.Struct({ nick: Schema.optional(Schema.NullOr(Schema.String)) })),
  mentions: Schema.Array(Schema.Struct({ id: Schema.String })), mention_roles: Schema.optional(Schema.Array(Schema.String)), webhook_id: Schema.optional(Schema.String),
  message_reference: Schema.optional(Schema.Struct({ message_id: Schema.String, channel_id: Schema.optional(Schema.String), guild_id: Schema.optional(Schema.String) })),
  referenced_message: Schema.optional(Schema.NullOr(Schema.Struct({ author: Schema.Struct({ id: Schema.String }) }))),
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
});

const decodePacketOption = Schema.decodeUnknownOption(packetSchema);

const decodeHello = Schema.decodeUnknownSync(helloSchema);

const decodeReady = Schema.decodeUnknownSync(readySchema);

const decodeGuild = Schema.decodeUnknownSync(guildSchema);

const decodeRoleEvent = Schema.decodeUnknownSync(roleEventSchema);

const decodeRoleDelete = Schema.decodeUnknownSync(roleDeleteSchema);

const decodeMessage = Schema.decodeUnknownSync(messageSchema);

export type Mention = Omit<typeof messageSchema.Type, "referenced_message" | "mention_roles" | "attachments"> & { readonly has_attachments?: true };

const MEMBER_MESSAGE_TYPES = [0, 19];

export interface GatewaySocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((event: { readonly data: string }) => void) | null;
  onclose: ((event: { readonly code: number }) => void) | null;
  onerror: (() => void) | null;
}

interface GatewayEvents {
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { readonly code: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export function forwardGatewayEvents(source: GatewayEvents, socket: GatewaySocket): void {
  source.addEventListener("message", event => {
    if (Predicate.isString(event.data)) socket.onmessage?.({ data: event.data });
    else socket.close(4000);
  });
  source.addEventListener("close", event => socket.onclose?.({ code: event.code }));
  source.addEventListener("error", () => socket.onerror?.());
}

export interface GatewaySession {
  sequence: number | null;
  sessionId: string | null;
  resumeUrl: string | null;
  botId: string | null;
  botRoleIds: Map<string, string>;
}

interface GatewayOptions {
  readonly token: string;
  readonly gatewayUrl: string;
  readonly session: GatewaySession;
  readonly connect: (url: string) => GatewaySocket;
  readonly client?: string;
  readonly onAck?: () => void;
  readonly onIdentify?: () => void;
  readonly onState?: (state: "hello" | "ready" | "resumed") => void;
  readonly checkpoint?: (session: GatewaySession) => void | Promise<void>;
  readonly mention: (message: Mention) => Promise<void>;
  readonly reportChannelId?: string | undefined;
  readonly signal: AbortSignal;
}

export async function connectGateway(options: GatewayOptions): Promise<number> {
  const { session, signal } = options;
  const client = options.client ?? "tiger-team-relay";
  const url = new URL(session.resumeUrl ?? options.gatewayUrl);
  url.searchParams.set("v", "10");
  url.searchParams.set("encoding", "json");
  const socket = options.connect(url.href);
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let acknowledged = true;
  let heartbeatInterval = 0;
  let dispatch: Promise<void> = Promise.resolve();

  return new Promise<number>(resolve => {
    let finished = false;

    function finish(code: number): void {
      if (finished) return;
      finished = true;
      clearTimeout(heartbeat);
      clearTimeout(watchdog);
      signal.removeEventListener("abort", abort);
      socket.close(4000);
      resolve(code);
    }

    function abort(): void { finish(1000); }

    function send(op: number, d: typeof packetSchema.Type["d"]): void {
      if (!finished) socket.send(JSON.stringify({ op, d }));
    }

    function beat(): void {
      if (!acknowledged) {
        finish(4000);

        return;
      }

      acknowledged = false;
      send(1, session.sequence);
    }

    function scheduleBeat(delay: number): void {
      if (finished) return;
      heartbeat = setTimeout(() => {
        beat();

        if (!finished) scheduleBeat(heartbeatInterval);
      }, delay);
    }

    async function handle(decoded: Option.Option<typeof packetSchema.Type>): Promise<void> {
      const packet = Option.getOrThrow(decoded);

      if (packet.op === 10) {
        clearTimeout(watchdog);
        const interval = decodeHello(packet.d).heartbeat_interval;
        heartbeatInterval = interval;
        options.onState?.("hello");
        scheduleBeat(Math.random() * interval);

        if (session.sessionId !== null && session.sequence !== null) {
          send(6, { token: options.token, session_id: session.sessionId, seq: session.sequence });
        } else {
          send(2, { token: options.token, intents: GATEWAY_INTENTS, properties: { os: "linux", browser: client, device: client } });

          if (!finished) options.onIdentify?.();
        }
      } else if (packet.op === 7) {
        finish(4000);
      } else if (packet.op === 9) {
        if (packet.d !== true) { session.sessionId = null; session.sequence = null; session.resumeUrl = null; await options.checkpoint?.(session); }

        finish(4000);
      } else if (packet.op === 0) {
        const owner = session.sessionId;

        if (packet.t === "READY") {
          const ready = decodeReady(packet.d);
          const resume = new URL(ready.resume_gateway_url);

          if (resume.protocol !== "wss:" || !resume.hostname.endsWith(".discord.gg")) throw new Error("Invalid resume URL");
          session.sessionId = ready.session_id;
          session.resumeUrl = ready.resume_gateway_url;
          session.botId = ready.user.id;
          session.botRoleIds.clear();
          options.onState?.("ready");
        } else if (packet.t === "RESUMED") {
          options.onState?.("resumed");
        } else if (packet.t === "GUILD_CREATE") {
          const guild = decodeGuild(packet.d);
          session.botRoleIds.delete(guild.id);
          const role = guild.roles?.find(value => value.managed && value.tags?.bot_id === session.botId);

          if (role) session.botRoleIds.set(guild.id, role.id);
        } else if (packet.t === "GUILD_ROLE_CREATE" || packet.t === "GUILD_ROLE_UPDATE") {
          const { guild_id, role } = decodeRoleEvent(packet.d);

          if (role.managed && role.tags?.bot_id === session.botId) session.botRoleIds.set(guild_id, role.id);
          else if (session.botRoleIds.get(guild_id) === role.id) session.botRoleIds.delete(guild_id);
        } else if (packet.t === "GUILD_ROLE_DELETE") {
          const { guild_id, role_id } = decodeRoleDelete(packet.d);

          if (session.botRoleIds.get(guild_id) === role_id) session.botRoleIds.delete(guild_id);
        } else if (packet.t === "GUILD_DELETE") {
          session.botRoleIds.delete(decodeGuild(packet.d).id);
        } else if (packet.t === "MESSAGE_CREATE") {
          const raw = packet.d;

          if (Predicate.isObject(raw) && !Array.isArray(raw)) {
            const rawAuthor = raw["author"];

            if (Predicate.isObject(rawAuthor) && !Array.isArray(rawAuthor) && Predicate.isString(rawAuthor["id"]) && Predicate.isString(rawAuthor["username"])) {
              if (rawAuthor["bot"] === true || (Predicate.isString(raw["webhook_id"]) && raw["webhook_id"] !== "")) {
                if (Predicate.isString(raw["id"]) && Predicate.isString(raw["channel_id"]) && Predicate.isString(raw["content"]) && Array.isArray(raw["mentions"])) {
                  if (packet.s !== undefined && packet.s !== null) session.sequence = packet.s;
                  await options.checkpoint?.(session);

                  return;
                }
              }

              if (Predicate.isString(raw["guild_id"]) && raw["guild_id"] !== "" && Predicate.isString(raw["id"]) && Predicate.isString(raw["channel_id"]) && Predicate.isString(raw["content"]) && Array.isArray(raw["mentions"])) {
                const roleId = session.botRoleIds.get(raw["guild_id"]);
                const hasBotMention = session.botId !== null && raw["mentions"].some(user => Predicate.isObject(user) && user["id"] === session.botId);
                const hasRoleMention = session.botId !== null && roleId !== undefined && Array.isArray(raw["mention_roles"]) && raw["mention_roles"].includes(roleId);
                const refMsg = raw["referenced_message"];
                const refAuthor = Predicate.isObject(refMsg) && !Array.isArray(refMsg) ? refMsg["author"] : undefined;
                const repliesToBot = session.botId !== null && Predicate.isObject(refAuthor) && !Array.isArray(refAuthor) && refAuthor["id"] === session.botId;
                const isReportChannel = raw["channel_id"] === options.reportChannelId;

                if (!hasBotMention && !hasRoleMention && !repliesToBot && !isReportChannel) {
                  if (packet.s !== undefined && packet.s !== null) session.sequence = packet.s;
                  await options.checkpoint?.(session);

                  return;
                }
              }
            }
          }

          const message = decodeMessage(packet.d);
          const { referenced_message: _reference, mention_roles: _roles, attachments, ...fields } = message;
          let forwarded: Mention = attachments?.length ? { ...fields, has_attachments: true } : fields;

          if (!message.author.bot && !message.webhook_id && !message.guild_id) {
            await options.mention({ ...forwarded, mentions: [] });
          } else if (!message.author.bot && !message.webhook_id && message.guild_id) {
            const roleId = session.botRoleIds.get(message.guild_id);

            if (session.botId !== null && roleId !== undefined && message.mention_roles?.includes(roleId)) {
              forwarded = {
                ...forwarded,
                content: forwarded.content.replaceAll(`<@&${roleId}>`, `<@${session.botId}>`),
                mentions: [{ id: session.botId }],
              };
            }

            const report = message.channel_id === options.reportChannelId && MEMBER_MESSAGE_TYPES.includes(message.type ?? 0);

            const mentions = forwarded.mentions.filter(user => user.id === session.botId);

            if (mentions.length > 0 || message.referenced_message?.author.id === session.botId) {
              await options.mention({ ...forwarded, mentions });
            } else if (report) {
              const { message_reference: _target, ...post } = forwarded;
              await options.mention({ ...post, mentions });
            }
          }
        }

        if (packet.t !== "READY" && (finished || session.sessionId !== owner)) return;

        if (packet.s !== undefined && packet.s !== null) session.sequence = packet.s;
        await options.checkpoint?.(session);
      }
    }

    socket.onmessage = event => {
      if (finished) return;
      let packet: Option.Option<typeof packetSchema.Type>;

      try {
        packet = decodePacketOption(JSON.parse(event.data));
      } catch {
        finish(4000);

        return;
      }

      if (Option.isSome(packet) && packet.value.op === 11) {
        acknowledged = true;
        options.onAck?.();

        return;
      }

      if (Option.isSome(packet) && packet.value.op === 1) {
        send(1, session.sequence);

        return;
      }

      dispatch = dispatch.then(() => finished ? undefined : handle(packet)).catch(() => finish(4000));
    };

    socket.onclose = event => {
      if (finished) return;

      if ([4007, 4009].includes(event.code)) { session.sessionId = null; session.sequence = null; session.resumeUrl = null; }

      finish(event.code);
    };

    socket.onerror = () => finish(4000);
    watchdog = setTimeout(() => finish(4000), 30_000);
    signal.addEventListener("abort", abort, { once: true });

    if (signal.aborted) abort();
  });
}
