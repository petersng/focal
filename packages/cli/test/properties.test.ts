import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clean, sanitizeMultiline } from "../src/report.js";

// C0 (except \n for multiline), DEL, C1, ESC, bidi overrides/isolates and Unicode line/paragraph separators.
const FORBIDDEN = new RegExp("[\\x00-\\x09\\x0b-\\x1f\\x7f-\\x9f\\u202a-\\u202e\\u2066-\\u2069\\u2028\\u2029]");

// Edges of every forbidden range: C0, ESC, DEL, C1 bounds, bidi overrides/isolates, line and paragraph separators.
const FORBIDDEN_CHARS = [
  "\x00",
  "\x08",
  "\x0b",
  "\x1b",
  "\x1f",
  "\x7f",
  "\x80",
  "\x9b",
  "\x9e",
  "\x9f",
  "\u202a",
  "\u202e",
  "\u2066",
  "\u2069",
  "\u2028",
  "\u2029",
];

// Biased towards hostile characters and escape-sequence fragments.
const arbHostile = fc.oneof(
  fc.string({ unit: "binary", maxLength: 200 }),
  fc
    .array(
      fc.oneof(
        fc.constantFrom(
          ...FORBIDDEN_CHARS,
          "\x1b[31m",
          "\x1b]0;title\x07",
          "\x1b]8;;http://x\x1b\\",
          "\x1b[",
          "\x9b",
          "\x9d",
          "\x7f",
          "‮",
          "⁦",
          " ",
          " ",
          "\n",
          "\r",
          "\t",
          "\0",
        ),
        fc.string({ maxLength: 10 }),
      ),
      { maxLength: 40 },
    )
    .map((parts) => parts.join("")),
);

describe("sanitizer properties", () => {
  it("clean output has no control characters or line breaks", () => {
    fc.assert(
      fc.property(arbHostile, (text) => {
        const out = clean(text);
        expect(out).not.toMatch(FORBIDDEN);
        expect(out).not.toContain("\n");
      }),
    );
  });

  // Lowercase and digits only: ESC followed by an uppercase letter is itself an escape sequence and is stripped with it.
  it.each([
    ["clean", clean],
    ["sanitizeMultiline", sanitizeMultiline],
  ])("%s drops each forbidden character and keeps the text around it", (_name, sanitize) => {
    fc.assert(
      fc.property(
        fc.constantFrom(...FORBIDDEN_CHARS),
        fc.stringMatching(/^[a-z0-9]{0,8}$/),
        fc.stringMatching(/^[a-z0-9]{0,8}$/),
        (bad, before, after) => {
          expect(sanitize(`ab${before}${bad}${after}cd`)).toBe(`ab${before}${after}cd`);
        },
      ),
    );
  });

  it("sanitizeMultiline output has no control characters except newline", () => {
    fc.assert(
      fc.property(arbHostile, (text) => {
        expect(sanitizeMultiline(text)).not.toMatch(FORBIDDEN);
      }),
    );
  });
});
