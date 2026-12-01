import type { Signal, SignalKind } from "../types.js";
import { matchSnippet } from "./snippet.js";
import type { Analyzer } from "./types.js";

type Describe = (text: string, match: RegExpExecArray) => string;

const fixed =
  (label: string): Describe =>
  () =>
    label;
const matched =
  (label: string): Describe =>
  (text, m) =>
    `${label}: ${matchSnippet(text, m)}`;

const KEY_MATERIAL = [
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/,
  /\bsk_(live|test)_[A-Za-z0-9]{16,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
];

const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/** Only short plain identifiers with few digits and no key material are safe to show. */
const isSafeName = (name: string) =>
  PLAIN_IDENTIFIER.test(name) && (name.match(/\d/g)?.length ?? 0) <= 3 && !KEY_MATERIAL.some((re) => re.test(name));

/** Names the assigned variable only, falling back to the bare keyword unless the name is a plain identifier. */
const credentialName: Describe = (text, m) => {
  const keyword = m[1]!;
  let start = m.index;
  for (let i = 0; i < 40 && start > 0 && /[\w$-]/.test(text[start - 1]!); i++) start--;
  const name = text.slice(start, m.index + keyword.length);
  return `hardcoded credential: ${isSafeName(name) ? name : keyword}`;
};

const PII_WORD = String.raw`(?<![A-Za-z0-9])(?:[eE]mail|[pP]hone|[sS][sS][nN]|[dD][oO][bB]|[iI][pP])(?![a-z])|(?<=[a-z_])(?:Email|Phone|SSN|DOB|Ip|IP)(?![a-z])`;

const PATTERNS: [SignalKind, Describe, RegExp][] = [
  ["secrets", fixed("AWS access key"), /\bAKIA[0-9A-Z]{16}\b/],
  ["secrets", fixed("GitHub token"), /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["secrets", fixed("GitHub fine-grained token"), /\bgithub_pat_[A-Za-z0-9_]{22,}/],
  ["secrets", fixed("Stripe key"), /\bsk_(live|test)_[A-Za-z0-9]{16,}\b/],
  ["secrets", fixed("Slack token"), /\bxox[abpr]-[A-Za-z0-9-]{10,}/],
  ["secrets", fixed("private key"), /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["secrets", credentialName, /(api[_-]?key|secret|password|passwd|token)["']?\s*(:=|=>|[:=])\s*["'][^"']{8,}["']/i],
  ["sql_raw", matched("raw SQL"), /\$(queryRaw|executeRaw)(Unsafe)?\b|\.(raw|query|execute|unsafe)\(/],
  [
    "sql_raw",
    fixed("string-built SQL"),
    /\b(SELECT\b[^\n]{0,200}?\bFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b(?:[^\n`]{0,200}?(?:\+|%\s+\w|\{\w)|[^`]{0,500}\$\{)/i,
  ],
  [
    "crypto",
    matched("crypto API"),
    /\b(createCipheriv|createDecipheriv|createHmac|createHash|createSign|randomBytes|timingSafeEqual|subtle\.(encrypt|decrypt|sign|digest|verify|deriveKey|importKey))\b/,
  ],
  [
    "crypto",
    fixed("crypto import"),
    /from\s+["'](node:)?crypto["']|require\(["'](node:)?crypto["']\)|^[ \t]*(?:-[ \t]*)?(?:import|from)\s+(hashlib|hmac|secrets|cryptography)\b/m,
  ],
  ["crypto", matched("password hashing"), /\b(bcrypt|argon2|scrypt|pbkdf2)\w*/i],
  [
    "pii_access",
    fixed("handles client IP address"),
    /\b(?:req|request)\.ip\b|x-forwarded-for|x-real-ip|\bremoteAddress\b|\bclient[_-]?ip\b|\bip_?address\b|\bremote_addr\b/i,
  ],
  [
    "pii_access",
    (_, m) => `logs personal data (${m[1]!.toLowerCase()})`,
    new RegExp(
      String.raw`\b(?:log|logger\.\w{1,20}|console\.\w{1,20}|logging\.\w{1,20}|print)\([^\n]{0,200}?(${PII_WORD})`,
    ),
  ],
];

/** Language-agnostic detector for secrets, raw SQL, crypto usage and PII handling in changed lines. */
export const genericAnalyzer: Analyzer = {
  name: "generic",
  analyze(hunk) {
    const seen = new Set<string>();
    const signals: Signal[] = [];
    for (const [kind, describe, re] of PATTERNS) {
      if (seen.has(kind)) continue;
      const m = re.exec(hunk.changedText);
      if (m) {
        seen.add(kind);
        signals.push({ kind, detail: describe(hunk.changedText, m) });
      }
    }
    return signals;
  },
};
