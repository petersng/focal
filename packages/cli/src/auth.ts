import { CliError } from "./errors.js";

export type Exec = (cmd: string, args: string[]) => Promise<string>;

const LOGIN_HINT = "No GitHub token found. Run `gh auth login` or set GITHUB_TOKEN.";

/**
 * Resolves a GitHub token: GITHUB_TOKEN, GH_TOKEN, then `gh auth token`.
 * @throws CliError (exit 1) with a login hint when none is available.
 */
export async function resolveToken(env: Record<string, string | undefined>, exec: Exec): Promise<string> {
  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  let out: string;
  try {
    out = (await exec("gh", ["auth", "token"])).trim();
  } catch {
    out = "";
  }
  if (!out) throw new CliError(LOGIN_HINT, 1);
  return out;
}
