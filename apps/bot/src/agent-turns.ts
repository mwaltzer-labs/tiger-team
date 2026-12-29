import * as Effect from "effect/Effect";
import { HISTORY_DAYS, TURN_TEXT, type Turn } from "./capabilities/history.ts";
import { AgentRequestStore } from "./stores/agent-request-store.ts";
import type { D1Failed } from "./stores/d1.ts";

export interface AgentRequest {
  readonly message_id: string;
  readonly channel_id: string;
  readonly requester_id: string;
  readonly request_text: string;
  readonly created_at: string;
  readonly reference_id: string | null;
}

export interface IdentifiedTurn extends Turn {
  readonly id: string;
}

export function readTurnsWithIds(
  row: AgentRequest,
  before: string,
  limit: number,
): Effect.Effect<IdentifiedTurn[], D1Failed, AgentRequestStore> {
  const since = new Date(Date.parse(row.created_at) - HISTORY_DAYS * 86_400_000).toISOString();

  return Effect.map(
    Effect.flatMap(AgentRequestStore, store => store.readTurns(row.requester_id, row.channel_id, before, since, limit)),
    rows => [...rows].reverse().map(item => ({
      id: item.id,
      at: item.at,
      request: item.request.slice(0, TURN_TEXT),
      answer: item.answer?.slice(0, TURN_TEXT) ?? null,
    })),
  );
}

export function readTurns(row: AgentRequest, before: string, limit: number): Effect.Effect<Turn[], D1Failed, AgentRequestStore> {
  return Effect.map(
    readTurnsWithIds(row, before, limit),
    turns => turns.map(({ at, request, answer }) => ({ at, request, answer })),
  );
}
