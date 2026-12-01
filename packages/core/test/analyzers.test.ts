import { describe, expect, it } from "vitest";
import { genericAnalyzer } from "../src/analyzers/generic.js";
import { createPrismaAnalyzer } from "../src/analyzers/prisma.js";
import { tsAuthAnalyzer } from "../src/analyzers/ts-auth.js";
import type { Analyzer } from "../src/analyzers/types.js";
import { loadPolicy } from "../src/policy/load.js";
import type { RawHunk } from "../src/split/split.js";

const hunk = (changedText: string, file = "src/x.ts"): RawHunk => ({
  file,
  startLine: 1,
  endLine: 1,
  symbol: null,
  parser: "fallback",
  complexity: null,
  text: changedText,
  changedText,
});

const kinds = (signals: { kind: string }[]) => signals.map((s) => s.kind);

describe("genericAnalyzer", () => {
  it.each([
    [`const key = "AKIAABCDEFGHIJKLMNOP";`, "secrets"],
    [`const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";`, "secrets"],
    [`const k = "sk_live_abcdefghijklmnop1234";`, "secrets"],
    [`token = "xoxb-123456789012-abcdefghij"`, "secrets"],
    [`"github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz"`, "secrets"],
    [`JWT_SECRET = "abcd1234efgh"`, "secrets"],
    [`clientSecret: "abcd1234efgh"`, "secrets"],
    [`"password": "hunter2hunter2"`, "secrets"],
    [`password := "hunter2hunter2"`, "secrets"],
    [`await prisma.$queryRawUnsafe(\`SELECT * FROM users WHERE id = \${id}\`);`, "sql_raw"],
    [`db.query("DELETE FROM users WHERE id = " + id)`, "sql_raw"],
    [`db.query("SELECT * FROM users WHERE name = '" + name + "'")`, "sql_raw"],
    [`cursor.execute(f"SELECT * FROM users WHERE id = {uid}")`, "sql_raw"],
    [`conn.execute("DELETE FROM t WHERE id = %s" % uid)`, "sql_raw"],
    [`client.query(sql)`, "sql_raw"],
    [`import { createCipheriv } from "node:crypto";`, "crypto"],
    [`-import hashlib`, "crypto"],
    [`from hashlib import sha256`, "crypto"],
    [`from cryptography.fernet import Fernet`, "crypto"],
    [`const hash = bcrypt.hashSync(pw, 10);`, "crypto"],
    [`import bcrypt from "bcryptjs"`, "crypto"],
    [`const h = crypto.createHash("md5");`, "crypto"],
    [`const k = crypto.scryptSync(pw, salt, 64);`, "crypto"],
    [`const k = pbkdf2Sync(pw, salt, 1e5, 64, "sha512");`, "crypto"],
    [`const h = argon2id.hash(pw);`, "crypto"],
    [`if (!crypto.timingSafeEqual(a, b)) throw err;`, "crypto"],
    [`logger.warn({ ip: req.ip }, "unmatched");`, "pii_access"],
    [`const ip = req.headers["X-Forwarded-For"];`, "pii_access"],
    [`const ipAddress = getIp();`, "pii_access"],
    [`const client_ip = sock.remoteAddress;`, "pii_access"],
    [`console.log(user.email)`, "pii_access"],
    [`logger.info("signup", { userEmail })`, "pii_access"],
    [`print(f"phone {phone}")`, "pii_access"],
    [`const a = environ["REMOTE_ADDR"] || remote_addr;`, "pii_access"],
    [`console.log(user.Email)`, "pii_access"],
    [`console.log(IP)`, "pii_access"],
    [`logger.info({ email })`, "pii_access"],
  ])("flags %s as %s", (text, kind) => {
    expect(kinds(genericAnalyzer.analyze(hunk(text)))).toContain(kind);
  });

  it.each([
    [`const tip = 1;`],
    [`console.log(zip, ship, recipient, tip)`],
    [`logger.info("catalog", { ipsum })`],
    [`const total = items.length;`],
    [`logger.info({ address: wallet.address })`],
  ])("does not flag %s as PII", (text) => {
    expect(genericAnalyzer.analyze(hunk(text))).toEqual([]);
  });

  it("never echoes key material glued to a credential keyword", () => {
    const details = (t: string) =>
      genericAnalyzer
        .analyze(hunk(t))
        .map((s) => s.detail)
        .join("|");
    expect(details(`AKIAABCDEFGHIJKLMNOP_secret: "abcd1234efgh"`)).not.toContain("AKIA");
    expect(details(`sk_live_abcdefghijklmnopqr_password = "abcd1234efgh"`)).not.toContain("sk_live_");
    expect(details(`JWT_SECRET = "abcd1234efgh"`)).toBe("hardcoded credential: JWT_SECRET");
  });

  it.each([
    [`abcdefghij-klmnopqrst-uvwxyz0123_secret: "abcd1234efgh"`, "secret"],
    [`Abcdef12-Ghijkl34-Mnopqr56-Stuvwx78-Yzabcd90_token = "abcd1234efgh"`, "token"],
    [`abc$defghijklmnopq_secret = "abcd1234efgh"`, "secret"],
    [`JWT_SECRET = "abcd1234efgh"`, "JWT_SECRET"],
    [`clientSecret: "abcd1234efgh"`, "clientSecret"],
    [`DB_PASSWORD = "abcd1234efgh"`, "DB_PASSWORD"],
    [`stripe_api_key = "abcd1234efgh"`, "stripe_api_key"],
  ])("shows only a plain identifier for %s", (text, name) => {
    expect(genericAnalyzer.analyze(hunk(text)).map((s) => s.detail)).toEqual([`hardcoded credential: ${name}`]);
  });

  it("describes PII matches", () => {
    expect(genericAnalyzer.analyze(hunk(`console.log(user.email)`))).toEqual([
      { kind: "pii_access", detail: "logs personal data (email)" },
    ]);
    expect(genericAnalyzer.analyze(hunk(`const ip = req.ip;`))).toEqual([
      { kind: "pii_access", detail: "handles client IP address" },
    ]);
  });

  it("describes matches readably without echoing secrets", () => {
    const details = (t: string) => genericAnalyzer.analyze(hunk(t)).map((s) => s.detail);
    expect(details(`const k = "AKIAABCDEFGHIJKLMNOP";`)).toEqual(["AWS access key"]);
    expect(details(`JWT_SECRET = "abcd1234efgh"`)).toEqual(["hardcoded credential: JWT_SECRET"]);
    expect(details(`const h = crypto.createHmac("sha256", k);`)).toEqual(["crypto API: createHmac"]);
    expect(details(`await prisma.$queryRawUnsafe(q);`)).toEqual(["raw SQL: $queryRawUnsafe"]);
    expect(details(`const t = "x"; \n`.repeat(1) + `apiKey: "abcd1234efgh"`).join()).not.toContain("abcd1234efgh");
  });

  it("ignores ordinary code", () => {
    expect(genericAnalyzer.analyze(hunk(`const total = items.reduce((a, b) => a + b, 0);`))).toEqual([]);
    expect(genericAnalyzer.analyze(hunk(`const author = post.author;`))).toEqual([]);
  });

  it("analyzes a huge repeated-keyword hunk quickly", () => {
    const start = performance.now();
    genericAnalyzer.analyze(hunk("update ".repeat(200_000)));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each([
    ["newline run", "\n".repeat(20_000) + "x"],
    ["space run", " ".repeat(20_000) + "x"],
  ])("analyzes a %s hunk quickly", (_, text) => {
    const start = performance.now();
    genericAnalyzer.analyze(hunk(text));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("tsAuthAnalyzer", () => {
  it.each([
    [`router.use(requireAuth);`],
    [`if (!user.roles.includes("admin")) throw new ForbiddenError();`],
    [`-    assertAdmin();`],
    [`const decoded = jwt.verify(token, secret);`],
    [`res.cookie("session", id, { httpOnly: true });`],
    [`if (user.role === "admin") return next();`],
    [`if (user.role !== "admin") return;`],
    [`-app.use(authMiddleware);`],
    [`if (!isAuthorized(user)) return;`],
    [`requireAuthentication();`],
    [`@require_auth`],
    [`def view(request): require_auth(request)`],
    [`if (!hasRole(user, "admin"))`],
    [`const session = await getServerSession();`],
    [`res.sendStatus(403);`],
  ])("flags %s", (text) => {
    expect(kinds(tsAuthAnalyzer.analyze(hunk(text)))).toEqual(["auth_change"]);
  });

  it("flags any change under an auth directory", () => {
    expect(kinds(tsAuthAnalyzer.analyze(hunk(`const x = 1;`, "src/middleware/auth.ts")))).toEqual(["auth_change"]);
  });

  it("names the matched identifier without regex source", () => {
    const [signal] = tsAuthAnalyzer.analyze(hunk(`await verifyAuthorizationProof(proof);`));
    expect(signal!.detail).toBe("touches authorization code: verifyAuthorizationProof");
    expect(signal!.detail).not.toContain("(?:");
  });

  it("ignores ordinary code", () => {
    expect(tsAuthAnalyzer.analyze(hunk(`const author = post.author;`))).toEqual([]);
  });
});

describe("tsAuthAnalyzer performance", () => {
  it("analyzes a repeated role-access hunk quickly", () => {
    const start = performance.now();
    tsAuthAnalyzer.analyze(hunk(".role ".repeat(20_000) + "x"));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

const TOKEN_SOUP = [
  "api_key=",
  '"',
  "'",
  "(",
  ")",
  "SELECT ",
  " FROM ",
  "log(",
  "auth",
  "authorization",
  "AKIA",
  "$queryRaw",
  "x",
  " ",
  "\n",
  "-",
  "_",
  "@",
  "+ ",
  "${",
  "ghp_",
  "pbkdf2",
].join("");

/** Deterministic text over all 16-bit code units (a Park-Miller generator). */
function pseudoRandomText(length: number): string {
  let state = 42;
  return Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return String.fromCharCode(state % 0x10000);
  }).join("");
}

describe("analyzer worst-case input", () => {
  const MB = 1_000_000;
  const inputs: [string, string][] = [
    ["1MB of spaces", " ".repeat(MB)],
    ["1MB of 'auth'", "auth".repeat(MB / 4)],
    ["1MB of 'a'", "a".repeat(MB)],
    ["1MB of newlines", "\n".repeat(MB)],
    ["repeated 'log('", "log(".repeat(250_000)],
    ["unclosed logger call with long args", "logger.info(" + "a,".repeat(500_000)],
    ["repeated 'console.log('", "console.log(".repeat(80_000)],
    ["repeated 'x-forwarded-for'", "x-forwarded-for".repeat(66_000)],
    ["repeated 'client_'", "client_".repeat(140_000)],
    ["repeated '(email'", "(email".repeat(170_000)],
    ["repeated 'api_key='", "api_key=".repeat(MB / 8)],
    ["repeated quotes", `"'`.repeat(MB / 2)],
    ["repeated '('", "(".repeat(MB)],
    ["repeated 'SELECT '", "SELECT ".repeat(MB / 7)],
    // About 1s at 1MB (the bounded string-built SQL pattern rescans after each FROM), so 100KB keeps headroom.
    ["100KB of 'SELECT x FROM '", "SELECT x FROM ".repeat(MB / 140)],
    ["repeated '${'", "${".repeat(MB / 2)],
    ["repeated key prefixes", "AKIAghp_sk_live_xoxb-".repeat(MB / 21)],
    ["repeated 'pbkdf2'", "pbkdf2".repeat(MB / 6)],
    ["repeated '$queryRaw'", "$queryRaw".repeat(MB / 9)],
    ["repeated 'authorization'", "authorization".repeat(MB / 13)],
    ["punctuation soup", "-_@+ ".repeat(MB / 5)],
    ["token soup", TOKEN_SOUP.repeat(Math.ceil(MB / TOKEN_SOUP.length)).slice(0, MB)],
    ["pseudo-random bytes", pseudoRandomText(MB)],
  ];
  const prisma = createPrismaAnalyzer();
  const analyzers: Analyzer[] = [genericAnalyzer, tsAuthAnalyzer, prisma];
  const cases = analyzers.flatMap((a) => inputs.map(([name, text]) => [a.name, name, a, text] as const));

  it.each(cases)("%s analyzes %s in under 2s", async (_, __, analyzer, text) => {
    await prisma.prepare!({
      policy: loadPolicy(`version: 1\npii:\n  fields: ["User.ssn", "User.email"]`),
      readFile: async () => null,
    });
    const start = performance.now();
    analyzer.analyze(hunk(text));
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
