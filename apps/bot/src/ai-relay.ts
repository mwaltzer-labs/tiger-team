import type { ApplicationAi } from "@tiger/core/application";
import type { TextModelAi } from "@tiger/core/text-model";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { WebResearchEnv } from "./web-research.ts";

const AI_RELAY_RUN_URL = "http://ai-relay.internal/ai/run";

const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.ObjectKeyword));

export interface AiRelayBinding {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

interface AiRelayEnv {
  readonly AI?: TextModelAi & WebResearchEnv["AI"];
  readonly AI_RELAY?: AiRelayBinding;
}

const relayRun = (relay: AiRelayBinding): ApplicationAi["run"] => async (model, input, options) => {
  const { skipCache, metadata: { feature } } = options.gateway;

  const response = await relay.fetch(AI_RELAY_RUN_URL, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, input, feature, skipCache }),
  });

  if (!response.ok) {
    await response.body?.cancel();

    if (response.status === 504) throw new Error("AI relay request timed out");
    throw new Error(`AI relay request failed with HTTP ${response.status}`);
  }

  const result = decodeResult(await response.text());

  if (Option.isNone(result)) throw new Error("AI relay request returned an invalid result");

  return result.value;
};

export function withAiRelay<E extends AiRelayEnv>(env: E): E {
  const { AI: native, AI_RELAY: relay } = env;

  if (relay === undefined) return env;

  return {
    ...env,
    AI: { run: relayRun(relay), websearch: native?.websearch?.bind(native) },
  };
}
