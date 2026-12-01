import { matchSnippet } from "./snippet.js";
import type { Analyzer } from "./types.js";

const AUTH_PATH = /(^|\/)(auth|authn|authz|session|sessions|permissions?|rbac|acl)(\/|\.|$)/i;
const AUTH_CODE = [
  /\b(require|ensure|assert|check|verify|is)(Auth|Authenticated|Admin|Role|Permission|Owner|Scope)s?\b/,
  /\b(require|ensure|check)_(auth|login|admin|permission)/,
  /auth(?:enticat|oriz)\w*/i,
  /auth\w{0,40}?(middleware|guard)/i,
  /\bhas(Role|Permission)s?\b/,
  /\b(jwt|jsonwebtoken|jose)\.(sign|verify|decode)\b/,
  /\b(passport|next-auth|lucia|clerk|auth0)\b/i,
  /\bgetServerSession\b/,
  /\.roles?\b[^\n]{0,200}?(\b(includes|has)\b|===|!==)/,
  /\b(Forbidden|Unauthorized)(Error|Exception)\b|\b(send)?[Ss]tatus\((401|403)\)/,
  /\bres\.cookie\(\s*["'](session|sid|token)/,
  /@(UseGuards|Roles|Authorized|login_required|permission_required)\b/,
];

/** Flags changes to authentication, authorization and session handling. */
export const tsAuthAnalyzer: Analyzer = {
  name: "ts-auth",
  analyze(hunk) {
    if (AUTH_PATH.test(hunk.file)) return [{ kind: "auth_change", detail: `file under auth path (${hunk.file})` }];
    for (const re of AUTH_CODE) {
      const m = re.exec(hunk.changedText);
      if (m)
        return [{ kind: "auth_change", detail: `touches authorization code: ${matchSnippet(hunk.changedText, m)}` }];
    }
    return [];
  },
};
