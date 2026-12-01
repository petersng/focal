import { getSchema } from "@mrleebo/prisma-ast";
import type { Signal } from "../types.js";
import type { Analyzer } from "./types.js";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Lists `Model.field` names whose `///` doc comment contains the annotation.
 * @param schema Contents of schema.prisma.
 * @param annotation Marker such as `@pii`.
 */
export function piiFieldsFromSchema(schema: string, annotation: string): string[] {
  const fields: string[] = [];
  for (const block of getSchema(schema).list) {
    if (block.type !== "model" && block.type !== "view" && block.type !== "type") continue;
    let pendingDoc = "";
    for (const prop of block.properties) {
      if (prop.type === "comment") {
        pendingDoc += prop.text;
      } else if (prop.type === "field") {
        if (pendingDoc.includes(annotation) || prop.comment?.includes(annotation))
          fields.push(`${block.name}.${prop.name}`);
        pendingDoc = "";
      } else {
        pendingDoc = "";
      }
    }
  }
  return fields;
}

const SCHEMA_GLOB = "**/schema.prisma";
const MAX_DISCOVERED_SCHEMAS = 5;

/** Creates a per-PR analyzer that flags reads and writes of PII fields. */
export function createPrismaAnalyzer(): Analyzer {
  let matchers: { qualified: string; re: RegExp }[] = [];
  let schemaPaths = new Set<string>();
  let unparseablePaths = new Set<string>();
  let annotation = "@pii";

  return {
    name: "prisma",
    async prepare({ policy, readFile, findFiles }) {
      annotation = policy.pii.prisma_annotation;
      const configured = policy.pii.schema_path;
      const configuredSchema = await readFile(configured);
      const schemas = new Map<string, string>();
      if (configuredSchema !== null) schemas.set(configured, configuredSchema);
      else if (findFiles) {
        const found = [...new Set(await findFiles(SCHEMA_GLOB))].sort().slice(0, MAX_DISCOVERED_SCHEMAS);
        const contents = await Promise.all(found.map((path) => readFile(path)));
        found.forEach((path, i) => contents[i] !== null && schemas.set(path, contents[i]!));
      }

      schemaPaths = new Set(schemas.size ? schemas.keys() : [configured]);
      unparseablePaths = new Set();
      const fromSchemas: string[] = [];
      for (const [path, schema] of schemas) {
        try {
          fromSchemas.push(...piiFieldsFromSchema(schema, annotation));
        } catch {
          // Without the schema we cannot tell which fields are PII, so configured fields still apply and schema edits stay T1.
          unparseablePaths.add(path);
        }
      }
      const qualified = [...new Set([...fromSchemas, ...policy.pii.fields])];
      matchers = qualified.map((q) => ({ qualified: q, re: new RegExp(`\\b${escape(q.split(".").pop()!)}\\b`) }));
    },
    analyze(hunk) {
      const fieldHits = matchers.filter((m) => m.re.test(hunk.changedText));
      if (!schemaPaths.has(hunk.file))
        return fieldHits.map((m): Signal => ({ kind: "pii_access", detail: m.qualified }));
      const signals: Signal[] = [];
      if (unparseablePaths.has(hunk.file)) signals.push({ kind: "pii_access", detail: "schema unparseable" });
      if (hunk.changedText.includes(annotation))
        signals.push({ kind: "pii_access", detail: "PII annotation changed in schema" });
      for (const m of fieldHits)
        signals.push({ kind: "pii_access", detail: `PII field changed in schema: ${m.qualified}` });
      return signals;
    },
  };
}
