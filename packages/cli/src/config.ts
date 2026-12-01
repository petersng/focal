import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REPO_PATTERN } from "@focal-review/github";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { CliError } from "./errors.js";

const UserConfigSchema = z.strictObject({ defaultRepo: z.string().regex(REPO_PATTERN).optional() });
export type UserConfig = z.infer<typeof UserConfigSchema>;

/** Path of the user config file, honouring XDG_CONFIG_HOME. */
export function configPath(env: Record<string, string | undefined>, home: string): string {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "focal", "config.yml");
}

const readIfExists = async (p: string): Promise<string | null> => {
  try {
    return await readFile(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
};

/**
 * Loads the user config. A missing file is an empty config.
 * @throws CliError (exit 2) when the file is not valid YAML or fails the schema.
 */
export async function loadUserConfig(
  path: string,
  read: (p: string) => Promise<string | null> = readIfExists,
): Promise<UserConfig> {
  const text = await read(path);
  if (text === null) return {};
  try {
    return UserConfigSchema.parse(parseYaml(text) ?? {});
  } catch (err) {
    const detail =
      err instanceof z.ZodError
        ? err.issues.map((i) => `\n${i.path.join(".") || "(root)"}: ${i.message}`).join("")
        : ` ${err instanceof Error ? err.message : String(err)}`;
    throw new CliError(`Invalid focal config at ${path}:${detail}`, 2, { cause: err });
  }
}
