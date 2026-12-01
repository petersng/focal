import { redact } from "@focal-review/github";
import type { Config } from "./config.js";

/** Logs an unexpected error to stderr with every configured secret redacted. */
export function logError(config: Pick<Config, "secrets">, err: unknown, context: string): void {
  const text = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
  process.stderr.write(`${redact(`[${context}] ${text}`, config.secrets)}\n`);
}
