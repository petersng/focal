import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import type { LlmConfig } from "../policy/load.js";
import { VERDICT_JSON_SCHEMA } from "./schema.js";
import { hunkPrompt, summaryPrompt, systemPrompt } from "./prompt.js";
import { type LlmCallOptions, type LlmClient, LlmUnavailableError, LlmVerdictSchema } from "./types.js";

type MessagesClient = Pick<Anthropic, "beta">;

/** Bedrock model IDs carry an `anthropic.` prefix; inference profiles (`us.anthropic.*`) and ARNs are kept as is. */
function bedrockModelId(model: string): string {
  return model.includes("anthropic.") || model.startsWith("arn:") ? model : `anthropic.${model}`;
}

/**
 * Claude client for the Anthropic API or Amazon Bedrock.
 * On the Anthropic API, refusals fall back server-side (`fallbacks: "default"`).
 */
export function createAnthropicClient(
  config: LlmConfig,
  client: MessagesClient,
  opts: { serverFallback: boolean; bedrock?: boolean },
): LlmClient {
  const model = opts.bedrock ? bedrockModelId(config.model) : config.model;
  const system = systemPrompt(config.context);

  async function call(user: string, json: boolean, { signal }: LlmCallOptions = {}): Promise<string> {
    let res;
    try {
      res = await client.beta.messages.create(
        {
          model,
          // Room for the tier, reason, comments and explanations of a large hunk.
          max_tokens: 8000,
          system,
          messages: [{ role: "user", content: user }],
          output_config: {
            effort: config.effort,
            ...(json ? { format: { type: "json_schema", schema: VERDICT_JSON_SCHEMA } } : {}),
          },
          ...(opts.serverFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
        },
        signal ? { signal } : undefined,
      );
    } catch (err) {
      throw new LlmUnavailableError(err instanceof Error ? err.message : String(err), { cause: err });
    }
    if (res.stop_reason === "refusal") throw new LlmUnavailableError("model declined the request");
    if (res.stop_reason === "max_tokens") throw new LlmUnavailableError("model output truncated");
    return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  }

  return {
    async classifyHunk(input, callOpts) {
      const text = await call(hunkPrompt(input), true, callOpts);
      try {
        return LlmVerdictSchema.parse(JSON.parse(text));
      } catch {
        throw new LlmUnavailableError("malformed verdict");
      }
    },
    summarize: (input, callOpts) => call(summaryPrompt(input), false, callOpts),
  };
}

/** Builds the underlying SDK client for `anthropic` or `bedrock`. */
export function anthropicSdk(
  config: LlmConfig,
  env: Record<string, string | undefined>,
): { client: MessagesClient; serverFallback: boolean; bedrock: boolean } | null {
  if (config.provider === "bedrock") {
    if (!env.AWS_REGION) return null;
    return {
      client: new AnthropicBedrockMantle({ awsRegion: env.AWS_REGION }) as unknown as MessagesClient,
      serverFallback: false,
      bedrock: true,
    };
  }
  if (!env.ANTHROPIC_API_KEY) return null;
  return {
    client: new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2 }),
    serverFallback: true,
    bedrock: false,
  };
}
