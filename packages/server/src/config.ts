import { z } from "zod";

const isOrigin = (u: string) => {
  if (!URL.canParse(u)) return false;
  const url = new URL(u);
  return (
    (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash && !u.includes("?") && !u.includes("#")
  );
};

const splitLogins = (raw: string) =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

const required = z.string().trim().min(1);
const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(10000),
  DATABASE_URL: required,
  FOCAL_BASE_URL: z
    .url()
    .refine((u) => /^https:\/\//.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(u), "must be https")
    .refine((u) => isOrigin(u), "must be an origin without a path, query or fragment"),
  FOCAL_SECRET_KEY: required.refine((k) => Buffer.from(k, "base64").length === 32, "must be 32 bytes, base64"),
  FOCAL_ALLOWED_ORGS: required.refine((v) => splitLogins(v).length > 0, "must list account logins or *"),
  GITHUB_APP_ID: required,
  GITHUB_APP_PRIVATE_KEY: required,
  GITHUB_CLIENT_ID: required,
  GITHUB_CLIENT_SECRET: required,
  ANTHROPIC_API_KEY: required,
});

const parseAllowedOrgs = (raw: string): string[] => {
  const logins = splitLogins(raw);
  return logins.includes("*") ? [] : logins.map((l) => l.toLowerCase());
};

/** Server settings from the environment. */
export interface Config {
  port: number;
  databaseUrl: string;
  /** Public origin as browsers send it in `Origin`, no trailing slash. */
  baseUrl: string;
  secretKey: Buffer;
  /** Lowercase account logins whose App installations may use Focal; empty means any account (`*`). */
  allowedOrgs: string[];
  githubAppId: string;
  githubPrivateKey: string;
  githubClientId: string;
  githubClientSecret: string;
  /** Environment handed to core's createLlmClient. */
  llmEnv: Record<string, string | undefined>;
  /** Values `redact` must strip from logs and stored errors. */
  secrets: string[];
}

/**
 * Validates the environment and fails fast.
 * @throws Error listing every missing or invalid variable by name.
 */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
    throw new Error(`Invalid or missing environment variables: ${names.join(", ")}`);
  }
  const e = parsed.data;
  const githubPrivateKey = e.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n");
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    baseUrl: new URL(e.FOCAL_BASE_URL).origin,
    secretKey: Buffer.from(e.FOCAL_SECRET_KEY, "base64"),
    allowedOrgs: parseAllowedOrgs(e.FOCAL_ALLOWED_ORGS),
    githubAppId: e.GITHUB_APP_ID,
    // Render stores multi-line values fine, but pasted keys often arrive with literal \n.
    githubPrivateKey,
    githubClientId: e.GITHUB_CLIENT_ID,
    githubClientSecret: e.GITHUB_CLIENT_SECRET,
    llmEnv: { ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY },
    secrets: [
      e.GITHUB_CLIENT_SECRET,
      e.GITHUB_APP_PRIVATE_KEY,
      githubPrivateKey,
      e.ANTHROPIC_API_KEY,
      e.FOCAL_SECRET_KEY,
      e.DATABASE_URL,
    ],
  };
}
