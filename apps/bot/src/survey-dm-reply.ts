import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { discordFetchWithRetry, type DiscordFetch, DISCORD_API } from "@tiger/core/discord";
import type { AgentRequest } from "./agent-turns.ts";

import { nonceFor } from "./nonce.ts";
import { readJson } from "./channel-context.ts";
import { verifyCommandId } from "./command-context.ts";
import type { RequestEnv } from "./bot-requests.ts";
import { D1Failed, tryD1 } from "./stores/d1.ts";
import { SurveyStore } from "./stores/survey-store.ts";
import { handleSurveyAction, type SurveySendStores } from "./survey.ts";
import { adminDiscord } from "./discord-admin-http.ts";

const decodePreviewOption = Schema.decodeUnknownOption(Schema.Struct({
  id: Schema.String,
  channel_id: Schema.String,
  author: Schema.Struct({ id: Schema.String }),
  components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ type: Schema.Finite, custom_id: Schema.optional(Schema.String), disabled: Schema.optional(Schema.Boolean) })) })),
}));

const decodeReply = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ content: Schema.String, components: Schema.optional(Schema.Array(Schema.Json)) }) }));

export type SurveyDmReplyEnv = Omit<RequestEnv, "DB">;

export function surveyDmReply<R>(env: SurveyDmReplyEnv, transport: DiscordFetch<R>, row: AgentRequest): Effect.Effect<string | null, D1Failed, SurveySendStores | R> {
  if (!env.JOBS || !row.reference_id) return Effect.succeed(null);
  const text = row.request_text.trim();
  const next = /^next page[.!]?$/iu.test(text);

  if (!next && !/^send (?:it|the survey|this survey)[.!]?$/iu.test(text)) return Effect.succeed(null);
  const jobsQueue = env.JOBS;
  const referenceId = row.reference_id;

  return Effect.gen(function* () {
    const gm = yield* Effect.flatMap(SurveyStore, store => store.isGmDmChannel(row.channel_id, row.requester_id));

    if (!gm) return null;

    const response = yield* discordFetchWithRetry(transport, `${DISCORD_API}/channels/${row.channel_id}/messages/${referenceId}`, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
    }).pipe(Effect.mapError(cause => new D1Failed({ operation: "survey-dm-reply.fetchMessage", cause: cause })));

    if (!response.ok) return null;
    const body = yield* readJson(response).pipe(Effect.mapError(cause => new D1Failed({ operation: "survey-dm-reply.readJson", cause })));
    const parsed = decodePreviewOption(body);

    if (Option.isNone(parsed)) return null;
    const message = parsed.value;

    if (message.id !== referenceId || message.channel_id !== row.channel_id || message.author.id !== env.DISCORD_APPLICATION_ID) return null;

    for (const button of message.components.flatMap(group => group.components)) {
      if (button.type !== 2 || button.disabled || !button.custom_id) continue;
      const customId = button.custom_id;
      const signed = yield* tryD1("survey-dm-reply.verifyButton", () => verifyCommandId(customId, env.FORM_SECRET));

      if (signed?.scope !== "survey" || signed.action !== (next ? "pg" : "send")) continue;

      const result = yield* handleSurveyAction({
        type: 3, actorId: row.requester_id, channelId: row.channel_id, id: row.message_id, messageId: message.id,
        customId, token: "", values: new Map(), selectedValues: [],
      }, signed, { env: { ...env, JOBS: jobsQueue }, now: row.created_at, directPreview: true });

      if (result === null) return null;

      const json = yield* tryD1("survey-dm-reply.parseReply", () => result.json());
      const { data } = yield* Effect.try({ try: () => decodeReply(json), catch: cause => new D1Failed({ operation: "survey-dm-reply.decodeReply", cause }) });

      if (!data.components) return data.content;
      const nonce = yield* tryD1("survey-dm-reply.nonce", () => nonceFor(`survey-page:${row.message_id}`));
      const components = data.components;

      yield* adminDiscord(env, transport, `/channels/${row.channel_id}/messages`, "POST", {
        content: data.content, components, allowed_mentions: { parse: [] },
        nonce, enforce_nonce: true,
      }).pipe(Effect.mapError(cause => new D1Failed({ operation: "survey-dm-reply.postReply", cause: cause })));

      return next ? "Check the survey message above. No invitations went out." : "Nothing was sent. Check the current survey above before you approve it.";
    }

    return null;
  });
}
