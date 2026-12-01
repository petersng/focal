import type { Node } from "web-tree-sitter";
import type { Language } from "../lang/detect.js";
import { BOOLEAN_OPS, DECISION_NODES, FUNCTION_NODES, NESTING_NODES } from "../lang/nodes.js";
import type { Complexity } from "../types.js";

const TERNARIES = new Set(["ternary_expression", "conditional_expression"]);

const isAlternative = (parent: Node, child: Node) =>
  parent.type === "if_statement" && parent.childForFieldName("alternative")?.id === child.id;

/**
 * Computes cyclomatic complexity and max nesting depth of one function, excluding nested functions.
 * @param fn A node whose type is in FUNCTION_NODES[lang].
 * @param addedLines 1-based new-file line numbers added by the change (0 `addedBranches` when omitted).
 * A branch counts as added when its decision node, boolean operator token, or ternary arm starts on an added line.
 * `addedBranches` covers the whole subtree, including nested functions such as inline callbacks.
 * `removedBranches` is always 0 here; the splitter fills it from deleted lines.
 */
export function measureComplexity(fn: Node, lang: Language, addedLines?: Set<number>): Complexity {
  const decisions = new Set(DECISION_NODES[lang]);
  const nesting = new Set(NESTING_NODES[lang]);
  const functions = new Set(FUNCTION_NODES[lang]);
  const bool = BOOLEAN_OPS[lang];
  let cyclomatic = 1;
  let maxDepth = 0;
  let addedBranches = 0;

  // Explicit stack: deep expression trees (e.g. a 20k-term concatenation) overflow a recursive walk.
  // `inner` marks nodes inside a nested function: they count toward addedBranches only.
  const stack: { node: Node; depth: number; inner: boolean }[] = [{ node: fn, depth: 0, inner: false }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { node, depth } = item;
    for (const child of node.namedChildren) {
      if (!child) continue;
      const inner = item.inner || functions.has(child.type);
      const operator = child.type === bool.node ? child.childForFieldName("operator") : null;
      const isBoolOp = !!operator && bool.ops.includes(operator.text);
      if (decisions.has(child.type) || isBoolOp) {
        if (!inner) cyclomatic++;
        const rows = TERNARIES.has(child.type) ? [child, ...child.namedChildren] : [operator ?? child];
        if (addedLines && rows.some((n) => n && addedLines.has(n.startPosition.row + 1))) addedBranches++;
      }
      const isElseIf = child.type === "if_statement" && (node.type === "else_clause" || isAlternative(node, child));
      const isNesting = !inner && nesting.has(child.type) && !isElseIf;
      const nextDepth = isNesting ? depth + 1 : depth;
      maxDepth = Math.max(maxDepth, nextDepth);
      stack.push({ node: child, depth: nextDepth, inner });
    }
  }
  return { cyclomatic, nesting: maxDepth, addedBranches, removedBranches: 0 };
}
