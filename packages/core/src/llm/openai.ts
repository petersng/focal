import OpenAI from "openai";
import type { LlmConfig } from "../policy/load.js";
import { VERDICT_JSON_SCHEMA } from "./schema.js";
import { hunkPrompt, summaryPrompt, systemPrompt } from "./prompt.js";
import { type LlmCallOptions, type LlmClient, LlmUnavailableError, LlmVerdictSchema } from "./types.js";

/** Client for OpenAI and OpenAI-compatible servers such as Ollama. */
export function createOpenAiClient(config: LlmConfig, client: OpenAI): LlmClient {
  const system = systemPrompt(config.context);
  async function call(user: string, json: boolean, { signal }: LlmCallOptions = {}): Promise<string> {
    try {
      const res = await client.chat.completions.create(
        {
          model: config.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          ...(json
            ? {
                response_format: {
                  type: "json_schema",
                  json_schema: { name: "verdict", schema: VERDICT_JSON_SCHEMA, strict: true },
                },
              }
            : {}),
        },
        signal ? { signal } : undefined,
      );
      const choice = res.choices[0];
      if (choice?.finish_reason === "length") throw new LlmUnavailableError("model output truncated");
      if (choice?.message.refusal) throw new LlmUnavailableError("model declined the request");
      return choice?.message.content ?? "";
    } catch (err) {
      throw err instanceof LlmUnavailableError
        ? err
        : new LlmUnavailableError(err instanceof Error ? err.message : String(err), { cause: err });
    }
  }

  return {
    async classifyHunk(input, opts) {
      const text = await call(hunkPrompt(input), true, opts);
      try {
        return LlmVerdictSchema.parse(JSON.parse(text));
      } catch {
        throw new LlmUnavailableError("malformed verdict");
      }
    },
    summarize: (input, opts) => call(summaryPrompt(input), false, opts),
  };
}

/** Builds the SDK client for `openai` or `ollama`. */
export function openAiSdk(config: LlmConfig, env: Record<string, string | undefined>): OpenAI | null {
  if (config.provider === "ollama") {
    return new OpenAI({
      apiKey: "ollama",
      baseURL: config.base_url ?? env.OLLAMA_BASE_URL ?? "http://localhost:11434/v1",
    });
  }
  if (!env.OPENAI_API_KEY) return null;
  return new OpenAI({ apiKey: env.OPENAI_API_KEY, ...(config.base_url ? { baseURL: config.base_url } : {}) });
}
