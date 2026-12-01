import { describe, expect, it, vi } from "vitest";
import { createPrismaAnalyzer, piiFieldsFromSchema } from "../src/analyzers/prisma.js";
import { loadPolicy } from "../src/policy/load.js";
import type { RawHunk } from "../src/split/split.js";

const schema = `
model User {
  id    Int    @id
  /// @pii
  ssn   String
  /// Primary email. @pii
  email String
  name  String
}

model Account {
  id            Int    @id
  routingNumber String
}
`;

const hunk = (changedText: string, file = "src/users.ts"): RawHunk => ({
  file,
  startLine: 1,
  endLine: 1,
  symbol: null,
  parser: "fallback",
  complexity: null,
  text: changedText,
  changedText,
});

describe("piiFieldsFromSchema", () => {
  it("finds fields with the annotation in their doc comment", () => {
    expect(piiFieldsFromSchema(schema, "@pii")).toEqual(["User.ssn", "User.email"]);
  });

  it("finds fields with the annotation in a trailing comment", () => {
    const trailing = `model User {\n  ssn   String // @pii\n  phone String /// @pii\n  name  String\n}`;
    expect(piiFieldsFromSchema(trailing, "@pii")).toEqual(["User.ssn", "User.phone"]);
  });

  it("includes view and type blocks", () => {
    const blocks = `view Profile {\n  /// @pii\n  ssn String\n}\ntype Address {\n  /// @pii\n  zip String\n}`;
    expect(piiFieldsFromSchema(blocks, "@pii")).toEqual(["Profile.ssn", "Address.zip"]);
  });
});

describe("prisma analyzer", () => {
  const policy = loadPolicy(`version: 1\npii:\n  fields: ["Account.routingNumber"]`);
  const readFile = async (p: string) => (p === "prisma/schema.prisma" ? schema : null);

  it("flags annotated and configured fields", async () => {
    const a = createPrismaAnalyzer();
    await a.prepare!({ policy, readFile });
    expect(a.analyze(hunk(`select: { ssn: true }`))).toEqual([{ kind: "pii_access", detail: "User.ssn" }]);
    expect(a.analyze(hunk(`row.push(user.email)`))).toEqual([{ kind: "pii_access", detail: "User.email" }]);
    expect(a.analyze(hunk(`acct.routingNumber`))).toEqual([{ kind: "pii_access", detail: "Account.routingNumber" }]);
  });

  it.each([
    `user["ssn"]`,
    `{"ssn": 1}`,
    `select: ["ssn"]`,
    `return ssn;`,
    `ssn.slice(0, 3)`,
    `SELECT ssn FROM users`,
    `const { ssn } = user;`,
    `data: { ssn }`,
    `-  ssn: true,`,
  ])("flags whole-word mention in %s", async (text) => {
    const a = createPrismaAnalyzer();
    await a.prepare!({ policy, readFile });
    expect(a.analyze(hunk(text))).toEqual([{ kind: "pii_access", detail: "User.ssn" }]);
  });

  it.each([`user.name`, `const emailer = makeEmailer();`, `const ssnLength = 9;`])(
    "ignores non-PII text: %s",
    async (text) => {
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile });
      expect(a.analyze(hunk(text))).toEqual([]);
    },
  );

  it("works with no schema file", async () => {
    const a = createPrismaAnalyzer();
    await a.prepare!({ policy, readFile: async () => null });
    expect(a.analyze(hunk(`acct.routingNumber`))).toHaveLength(1);
  });

  it("flags edits to annotated schema lines", async () => {
    const a = createPrismaAnalyzer();
    await a.prepare!({ policy, readFile });
    expect(a.analyze(hunk(`-  /// @pii\n  ssn String`, "prisma/schema.prisma"))).toEqual([
      { kind: "pii_access", detail: "PII annotation changed in schema" },
      { kind: "pii_access", detail: "PII field changed in schema: User.ssn" },
    ]);
  });

  it("flags schema edits that mention a PII field without touching the annotation", async () => {
    const a = createPrismaAnalyzer();
    await a.prepare!({ policy, readFile });
    expect(a.analyze(hunk(`-  ssn   String\n  ssn   String?`, "prisma/schema.prisma"))).toEqual([
      { kind: "pii_access", detail: "PII field changed in schema: User.ssn" },
    ]);
  });

  describe("malformed schema", () => {
    const broken = `model User {\n  /// @pii\n  ssn String\n  oops ( {\n`;
    const brokenRead = async (p: string) => (p === "prisma/schema.prisma" ? broken : null);

    it("falls back to configured fields instead of throwing", async () => {
      const a = createPrismaAnalyzer();
      await expect(a.prepare!({ policy, readFile: brokenRead })).resolves.toBeUndefined();
      expect(a.analyze(hunk(`acct.routingNumber`))).toEqual([{ kind: "pii_access", detail: "Account.routingNumber" }]);
    });

    it("flags every schema hunk while the schema is unparseable", async () => {
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile: brokenRead });
      expect(a.analyze(hunk(`  oops ( {`, "prisma/schema.prisma"))).toEqual([
        { kind: "pii_access", detail: "schema unparseable" },
      ]);
    });
  });

  describe("schema discovery", () => {
    const nested = async (p: string) => (p === "backend/prisma/schema.prisma" ? schema : null);
    const findFiles = async (glob: string) => (glob === "**/schema.prisma" ? ["backend/prisma/schema.prisma"] : []);

    it("flags PII fields from a schema found by findFiles", async () => {
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile: nested, findFiles });
      expect(a.analyze(hunk(`select: { ssn: true }`))).toEqual([{ kind: "pii_access", detail: "User.ssn" }]);
    });

    it("flags edits to annotated lines in a discovered schema", async () => {
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile: nested, findFiles });
      expect(a.analyze(hunk(`-  /// @pii\n  ssn String`, "backend/prisma/schema.prisma"))).toEqual([
        { kind: "pii_access", detail: "PII annotation changed in schema" },
        { kind: "pii_access", detail: "PII field changed in schema: User.ssn" },
      ]);
    });

    it("does not discover without findFiles", async () => {
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile: nested });
      expect(a.analyze(hunk(`select: { ssn: true }`))).toEqual([]);
    });

    it("skips discovery when the configured schema exists", async () => {
      const a = createPrismaAnalyzer();
      const spy = vi.fn(findFiles);
      await a.prepare!({ policy, readFile, findFiles: spy });
      expect(spy).not.toHaveBeenCalled();
    });

    it("discovers when an explicit schema_path is missing", async () => {
      const explicit = loadPolicy(`version: 1\npii:\n  schema_path: db/missing.prisma`);
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy: explicit, readFile: nested, findFiles });
      expect(a.analyze(hunk(`select: { ssn: true }`))).toHaveLength(1);
    });

    it("loads at most 5 schemas, sorted by path", async () => {
      const paths = [
        "g/schema.prisma",
        "f/schema.prisma",
        "e/schema.prisma",
        "d/schema.prisma",
        "c/schema.prisma",
        "b/schema.prisma",
        "a/schema.prisma",
      ];
      const read = vi.fn(async (p: string) =>
        p === "prisma/schema.prisma" ? null : `model M {\n  /// @pii\n  f_${p[0]} String\n}`,
      );
      const a = createPrismaAnalyzer();
      await a.prepare!({ policy, readFile: read, findFiles: async () => paths });
      expect(
        a
          .analyze(hunk(`f_e f_a`))
          .map((s) => s.detail)
          .sort(),
      ).toEqual(["M.f_a", "M.f_e"]);
      expect(a.analyze(hunk(`f_f`))).toEqual([]);
      expect(a.analyze(hunk(`f_g`))).toEqual([]);
    });
  });
});
