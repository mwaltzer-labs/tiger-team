import type { D1Database } from "@tiger/core/d1-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { tryD1, type D1Failed } from "./d1.ts";
import { DELIVERED_ANSWER, SHOWN_ANSWER } from "./stored-answer.ts";

export interface ConversationTurnRow {
  readonly id: string;
  readonly at: string;
  readonly request: string;
  readonly answer: string | null;
}

export interface MacroSourceRow {
  readonly at: string;
  readonly content: string;
}

export interface PastRequestMatchRow {
  readonly at: string;
  readonly request: string;
  readonly state: string;
  readonly outcome: string | null;
}

export interface EarlierAnswerRow {
  readonly at: string;
  readonly asker: string | null;
  readonly request: string;
  readonly answer: string | null;
}

export interface ChannelBotMessageRow {
  readonly at: string;
  readonly direction: string;
  readonly who: string;
  readonly content: string;
}

export interface MentionedMemberRow {
  readonly id: string;
  readonly name: string;
}

export interface RecentReplyRow {
  readonly id: string;
  readonly requester: string | null;
  readonly text: string;
}

export interface ActiveCallerRow {
  readonly name: string;
  readonly rank: string;
  readonly duties: string;
}

export interface RequestTagRow {
  readonly tag: string;
  readonly reference_id: string | null;
}

export interface ToolRunRecordRow {
  readonly message_id: string;
  readonly channel_id: string;
  readonly requester_id: string;
  readonly request_text: string;
  readonly created_at: string;
  readonly reference_id: string | null;
  readonly open_run: string | null;
  readonly lease_owner: string | null;
  readonly caller_rank: string | null;
  readonly caller_duties: string | null;
}

export interface AgentRequestService {
  readonly readTurns: (requesterId: string, channelId: string, before: string, since: string, limit: number) => Effect.Effect<readonly ConversationTurnRow[], D1Failed>;
  readonly listReceivedMacros: (authorId: string, channelId: string, since: string, beforeMessageId: string) => Effect.Effect<readonly MacroSourceRow[], D1Failed>;
  readonly listAnswerMacros: (requesterId: string, channelId: string, since: string, beforeMessageId: string) => Effect.Effect<readonly MacroSourceRow[], D1Failed>;
  readonly searchPastRequests: (terms: string, requesterId: string, channelId: string, excludeMessageId: string) => Effect.Effect<readonly PastRequestMatchRow[], D1Failed>;
  readonly readEarlierAnswers: (channelId: string, before: string, since: string, limit: number) => Effect.Effect<readonly EarlierAnswerRow[], D1Failed>;
  readonly readChannelBotMessages: (channelId: string, since: string, filter: string | null, limit: number) => Effect.Effect<readonly ChannelBotMessageRow[], D1Failed>;
  readonly readMentionedMembers: (ids: readonly string[]) => Effect.Effect<readonly MentionedMemberRow[], D1Failed>;
  readonly readRecentReplies: (channelId: string, since: string, before: string, limit: number) => Effect.Effect<readonly RecentReplyRow[], D1Failed>;
  readonly readSavedPrompt: (requestId: string) => Effect.Effect<string | null, D1Failed>;
  readonly insertPrompt: (requestId: string, prompt: string, now: string) => Effect.Effect<void, D1Failed>;
  readonly listActiveEffectKinds: (requestId: string) => Effect.Effect<readonly { readonly kind: string }[], D1Failed>;
  readonly countOpenReminders: (requestId: string, memberId: string, channelId: string) => Effect.Effect<number, D1Failed>;
  readonly readActiveMemberName: (memberId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readActiveCaller: (memberId: string) => Effect.Effect<ActiveCallerRow | null, D1Failed>;
  readonly readRequestTag: (messageId: string) => Effect.Effect<RequestTagRow | null, D1Failed>;
  readonly readActiveReactionEmoji: (requestId: string) => Effect.Effect<string | null, D1Failed>;
  readonly readToolRunRecord: (requestNow: string, runId: string) => Effect.Effect<ToolRunRecordRow | null, D1Failed>;
}

export class AgentRequestStore extends Context.Service<AgentRequestStore, AgentRequestService>()("tiger/bot/AgentRequestStore") {
  static layer(db: D1Database): Layer.Layer<AgentRequestStore> {
    return Layer.succeed(AgentRequestStore, AgentRequestStore.of({
      readTurns: (requesterId, channelId, before, since, limit) => tryD1("agent-request.readTurns", async () =>
        (await db.prepare(`SELECT r.message_id AS id, r.created_at AS at, r.request_text AS request, ${SHOWN_ANSWER} AS answer
    FROM bot_requests r WHERE r.requester_id = ? AND r.channel_id = ? AND CAST(r.message_id AS INTEGER) < CAST(? AS INTEGER) AND r.created_at >= ? AND r.reply_id IS NOT NULL AND r.state != 'cancelled'
    ORDER BY CAST(r.message_id AS INTEGER) DESC LIMIT ?`).bind(requesterId, channelId, before, since, limit).all<ConversationTurnRow>()).results),

      listReceivedMacros: (authorId, channelId, since, beforeMessageId) => tryD1("agent-request.listReceivedMacros", async () =>
        (await db.prepare("SELECT created_at AS at, content FROM bot_messages WHERE author_id = ? AND channel_id = ? AND direction = 'received' AND created_at >= ? AND CAST(message_id AS INTEGER) < CAST(? AS INTEGER) ORDER BY created_at DESC LIMIT 40")
          .bind(authorId, channelId, since, beforeMessageId).all<MacroSourceRow>()).results),

      listAnswerMacros: (requesterId, channelId, since, beforeMessageId) => tryD1("agent-request.listAnswerMacros", async () =>
        (await db.prepare(`SELECT * FROM (SELECT r.created_at AS at, ${DELIVERED_ANSWER} AS content FROM bot_requests r WHERE r.requester_id = ? AND r.channel_id = ? AND r.created_at >= ?
    AND CAST(r.message_id AS INTEGER) < CAST(? AS INTEGER)) WHERE content IS NOT NULL ORDER BY at DESC LIMIT 40`)
          .bind(requesterId, channelId, since, beforeMessageId).all<MacroSourceRow>()).results),

      searchPastRequests: (terms, requesterId, channelId, excludeMessageId) => tryD1("agent-request.searchPastRequests", async () =>
        (await db.prepare(`SELECT r.created_at AS at, r.request_text AS request, r.state, COALESCE(${DELIVERED_ANSWER}, a.result) AS outcome FROM past_requests_fts f
        JOIN bot_requests r ON r.message_id = f.message_id LEFT JOIN discord_admin_requests a ON a.message_id = r.message_id
        WHERE past_requests_fts MATCH ? AND r.requester_id = ? AND r.channel_id = ? AND r.message_id != ? ORDER BY rank LIMIT 6`)
          .bind(terms, requesterId, channelId, excludeMessageId).all<PastRequestMatchRow>()).results),

      readEarlierAnswers: (channelId, before, since, limit) => tryD1("agent-request.readEarlierAnswers", async () =>
        (await db.prepare(`SELECT r.created_at AS at, m.display_name AS asker, r.request_text AS request, ${SHOWN_ANSWER} AS answer
        FROM bot_requests r LEFT JOIN members m ON m.id = r.requester_id WHERE r.channel_id = ? AND CAST(r.message_id AS INTEGER) < CAST(? AS INTEGER) AND r.created_at >= ? AND r.reply_id IS NOT NULL AND r.state != 'cancelled'
        ORDER BY CAST(r.message_id AS INTEGER) DESC LIMIT ?`)
          .bind(channelId, before, since, limit).all<EarlierAnswerRow>()).results),

      readChannelBotMessages: (channelId, since, filter, limit) => tryD1("agent-request.readChannelBotMessages", async () =>
        (await db.prepare(`SELECT b.created_at AS at, b.direction, COALESCE(m.display_name, 'someone') AS who, b.content
        FROM bot_messages b LEFT JOIN members m ON m.id = b.author_id
        WHERE b.channel_id = ?1 AND b.created_at >= ?2 AND (?3 IS NULL OR lower(b.content) LIKE ?3 ESCAPE '\\') ORDER BY b.created_at DESC LIMIT ?4`)
          .bind(channelId, since, filter, limit).all<ChannelBotMessageRow>()).results),

      readMentionedMembers: ids => tryD1("agent-request.readMentionedMembers", async () =>
        (await db.prepare(`SELECT id, display_name AS name FROM members WHERE left_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`)
          .bind(...ids).all<MentionedMemberRow>()).results),

      readRecentReplies: (channelId, since, before, limit) => tryD1("agent-request.readRecentReplies", async () =>
        (await db.prepare(`SELECT at, id, requester, text FROM (
      SELECT * FROM (
      SELECT r.created_at AS at, r.message_id AS id, r.requester_id AS requester, ${SHOWN_ANSWER} AS text
        FROM bot_requests r WHERE r.channel_id = ? AND r.reply_id IS NOT NULL AND r.state != 'cancelled' AND r.created_at >= ? AND r.created_at < ?
        AND text IS NOT NULL ORDER BY r.created_at DESC, r.message_id DESC LIMIT ?)
      UNION ALL
      SELECT * FROM (
      SELECT m.created_at, m.message_id, NULL, m.content FROM bot_messages m WHERE m.channel_id = ? AND m.direction = 'posted' AND m.created_at >= ? AND m.created_at < ?
        AND NOT EXISTS (SELECT 1 FROM bot_requests r WHERE r.reply_id = m.message_id OR r.reply_id = m.reference_id)
        ORDER BY m.created_at DESC, m.message_id DESC LIMIT ?)
    ) ORDER BY at DESC, CAST(id AS INTEGER) DESC LIMIT ?`).bind(channelId, since, before, limit, channelId, since, before, limit, limit).all<RecentReplyRow>()).results),

      readSavedPrompt: requestId => tryD1("agent-request.readSavedPrompt", async () =>
        (await db.prepare("SELECT prompt FROM agent_prompts WHERE request_id = ?").bind(requestId).first<{ readonly prompt: string }>())?.prompt ?? null),

      insertPrompt: (requestId, prompt, now) => Effect.asVoid(tryD1("agent-request.insertPrompt", () =>
        db.prepare("INSERT OR IGNORE INTO agent_prompts (request_id, prompt, created_at) VALUES (?, ?, ?)").bind(requestId, prompt, now).run())),

      listActiveEffectKinds: requestId => tryD1("agent-request.listActiveEffectKinds", async () =>
        (await db.prepare("SELECT kind FROM bot_effects WHERE request_id = ? AND status NOT IN ('cancelled', 'failed')").bind(requestId).all<{ readonly kind: string }>()).results),

      countOpenReminders: (requestId, memberId, channelId) => tryD1("agent-request.countOpenReminders", async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM member_reminders WHERE request_id = ? AND member_id = ? AND channel_id = ? AND status = 'open'").bind(requestId, memberId, channelId).first<{ readonly n: number }>())?.n ?? 0),

      readActiveMemberName: memberId => tryD1("agent-request.readActiveMemberName", async () =>
        (await db.prepare("SELECT display_name AS name FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first<{ readonly name: string }>())?.name ?? null),

      readActiveCaller: memberId => tryD1("agent-request.readActiveCaller", () =>
        db.prepare("SELECT display_name AS name, rank, duties FROM members WHERE id = ? AND left_at IS NULL").bind(memberId).first<ActiveCallerRow>()),

      readRequestTag: messageId => tryD1("agent-request.readRequestTag", () =>
        db.prepare("SELECT requester_tag AS tag, reference_id FROM bot_requests WHERE message_id = ?").bind(messageId).first<RequestTagRow>()),

      readActiveReactionEmoji: requestId => tryD1("agent-request.readActiveReactionEmoji", async () =>
        (await db.prepare("SELECT json_extract(payload, '$.emoji') AS emoji FROM bot_effects WHERE request_id = ? AND kind = 'react' AND status NOT IN ('cancelled', 'failed') LIMIT 1").bind(requestId).first<{ readonly emoji: string | null }>())?.emoji ?? null),

      readToolRunRecord: (requestNow, runId) => tryD1("agent-request.readToolRunRecord", () =>
        db.prepare(`SELECT r.message_id, r.channel_id, r.requester_id, r.request_text, r.created_at, r.reference_id,
      b.run_id AS open_run, b.lease_owner AS lease_owner, m.rank AS caller_rank, m.duties AS caller_duties
    FROM bot_requests r
    LEFT JOIN bot_runs b ON b.run_id = r.message_id AND b.state = 'running' AND b.lease_until > ?
    LEFT JOIN members m ON m.id = r.requester_id AND m.left_at IS NULL
    WHERE r.message_id = ?`).bind(requestNow, runId).first<ToolRunRecordRow>()),
    }));
  }
}
