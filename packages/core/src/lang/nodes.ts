import type { Node } from "web-tree-sitter";
import type { Language } from "./detect.js";

const JS_FUNCTIONS = [
  "function_declaration",
  "generator_function_declaration",
  "method_definition",
  "arrow_function",
  "function_expression",
];
const JS_DECISIONS = [
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "switch_case",
  "catch_clause",
  "ternary_expression",
];
const JS_NESTING = [
  "if_statement",
  "for_statement",
  "for_in_statement",
  "while_statement",
  "do_statement",
  "switch_statement",
  "try_statement",
];

/** Node types treated as function boundaries when splitting hunks. */
export const FUNCTION_NODES: Record<Language, string[]> = {
  typescript: JS_FUNCTIONS,
  tsx: JS_FUNCTIONS,
  javascript: JS_FUNCTIONS,
  python: ["function_definition"],
  go: ["function_declaration", "method_declaration", "func_literal"],
};

/** Node types that add one to cyclomatic complexity. Boolean operators are counted separately. */
export const DECISION_NODES: Record<Language, string[]> = {
  typescript: JS_DECISIONS,
  tsx: JS_DECISIONS,
  javascript: JS_DECISIONS,
  python: [
    "if_statement",
    "elif_clause",
    "for_statement",
    "while_statement",
    "except_clause",
    "conditional_expression",
    "case_clause",
  ],
  go: ["if_statement", "for_statement", "expression_case", "type_case", "communication_case"],
};

/** Node types that increase nesting depth. */
export const NESTING_NODES: Record<Language, string[]> = {
  typescript: JS_NESTING,
  tsx: JS_NESTING,
  javascript: JS_NESTING,
  python: ["if_statement", "for_statement", "while_statement", "try_statement", "with_statement", "match_statement"],
  go: ["if_statement", "for_statement", "expression_switch_statement", "type_switch_statement", "select_statement"],
};

/** Boolean operator node types and the operator tokens that count as branches. */
export const BOOLEAN_OPS: Record<Language, { node: string; ops: string[] }> = {
  typescript: { node: "binary_expression", ops: ["&&", "||", "??"] },
  tsx: { node: "binary_expression", ops: ["&&", "||", "??"] },
  javascript: { node: "binary_expression", ops: ["&&", "||", "??"] },
  python: { node: "boolean_operator", ops: ["and", "or"] },
  go: { node: "binary_expression", ops: ["&&", "||"] },
};

const JS_TRIVIA = { comment: "comment", import_statement: "import", template_string: "string" } as const;

/**
 * Node types the trivia classifier indexes, by kind. Strings are the multi-line kinds only, so a deleted
 * `// ...` line inside one stays code. Python docstrings and dynamic `import()` calls count as code.
 */
export const TRIVIA_NODES: Record<Language, Record<string, "comment" | "import" | "string">> = {
  typescript: JS_TRIVIA,
  tsx: JS_TRIVIA,
  javascript: JS_TRIVIA,
  python: {
    comment: "comment",
    import_statement: "import",
    import_from_statement: "import",
    future_import_statement: "import",
    string: "string",
  },
  go: { comment: "comment", import_declaration: "import", raw_string_literal: "string" },
};

/** A trimmed line that is a whole line comment or block-comment opener, judged from text alone. */
const C_COMMENT = /^\/\/|^\/\*(?:(?!\*\/).)*(?:\*\/\s*)?$/;
export const LINE_COMMENT: Record<Language, RegExp> = {
  typescript: C_COMMENT,
  tsx: C_COMMENT,
  javascript: C_COMMENT,
  python: /^#/,
  go: C_COMMENT,
};

/** A trimmed line that starts a static import, judged from text alone. */
const JS_IMPORT = /^import(?=[\s{*"'])/;
export const LINE_IMPORT: Record<Language, RegExp> = {
  typescript: JS_IMPORT,
  tsx: JS_IMPORT,
  javascript: JS_IMPORT,
  python: /^(?:import|from)\s/,
  go: /^import[\s(]/,
};

/**
 * Best-effort name for a function node: its own name, or the variable/property it is assigned to.
 * @returns The symbol name, or null for anonymous functions.
 */
export function symbolName(node: Node): string | null {
  const own = node.childForFieldName("name");
  if (own) return own.text;
  const parent = node.parent;
  if (parent?.type === "variable_declarator" || parent?.type === "pair" || parent?.type === "assignment_expression") {
    return (
      (parent.childForFieldName("name") ?? parent.childForFieldName("key") ?? parent.childForFieldName("left"))?.text ??
      null
    );
  }
  return null;
}
