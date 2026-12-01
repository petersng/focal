import type { LlmConfig } from "../policy/load.js";
import { anthropicSdk, createAnthropicClient } from "./anthropic.js";
import { createOpenAiClient, openAiSdk } from "./openai.js";
import type { LlmClient } from "./types.js";

/**
 * Creates the configured LLM client.
 * @returns null when `mode` is `off` or the provider's credentials are missing (classification runs rules-only).
 */
export function createLlmClient(config: LlmConfig, env: Record<string, string | undefined>): LlmClient | null {
  if (config.mode === "off") return null;
  if (config.provider === "anthropic" || config.provider === "bedrock") {
    const sdk = anthropicSdk(config, env);
    return sdk
      ? createAnthropicClient(config, sdk.client, { serverFallback: sdk.serverFallback, bedrock: sdk.bedrock })
      : null;
  }
  const sdk = openAiSdk(config, env);
  return sdk ? createOpenAiClient(config, sdk) : null;
}
