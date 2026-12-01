import { createRequire } from "node:module";
import { Language as TsLanguage, Parser } from "web-tree-sitter";
import type { Language } from "./detect.js";

const require = createRequire(import.meta.url);

const WASM_PATHS: Record<Language, string> = {
  typescript: "tree-sitter-typescript/tree-sitter-typescript.wasm",
  tsx: "tree-sitter-typescript/tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript/tree-sitter-javascript.wasm",
  python: "tree-sitter-python/tree-sitter-python.wasm",
  go: "tree-sitter-go/tree-sitter-go.wasm",
};

let init: Promise<void> | null = null;
const parsers = new Map<Language, Promise<Parser>>();

/**
 * Returns a cached tree-sitter parser for a language, loading its WASM grammar on first use.
 * A failed load is evicted from the cache so the next call retries.
 * @param lang A supported language from `detectLanguage`.
 */
export function getParser(lang: Language): Promise<Parser> {
  const ready = (init ??= Parser.init().catch((err: unknown) => {
    init = null;
    throw err;
  }));
  let parser = parsers.get(lang);
  if (!parser) {
    parser = ready
      .then(async () => {
        const language = await TsLanguage.load(require.resolve(WASM_PATHS[lang]));
        const p = new Parser();
        p.setLanguage(language);
        return p;
      })
      .catch((err: unknown) => {
        parsers.delete(lang);
        throw err;
      });
    parsers.set(lang, parser);
  }
  return parser;
}
