import { classify, type LlmClient } from "@focal-review/core";
import { describe, expect, it, vi } from "vitest";
import { formatFatal, runCheck, type CheckDeps, type CheckOptions } from "../src/check.js";
import { CliError } from "../src/errors.js";
import type { GitHubSource } from "@focal-review/github";

const DIFF = `diff --git a/src/config.ts b/src/config.ts
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,1 +1,1 @@
-export const key = "";
+export const key = "AKIAABCDEFGHIJKLMNOP";
`;

const opts = (over: Partial<CheckOptions> = {}): CheckOptions => ({
  prArg: "o/r#7",
  json: false,
  noLlm: false,
  verbose: false,
  color: false,
  ...over,
});

function setup(files: Record<string, string> = {}, over: Partial<GitHubSource> = {}) {
  const reads: Array<{ path: string; ref: string }> = [];
  const github: GitHubSource = {
    getPr: async () => ({
      title: "Add key",
      url: "https://github.com/o/r/pull/7",
      headSha: "head",
      baseSha: "base",
      changedFiles: 1,
    }),
    getDiff: async () => DIFF,
    listFiles: async () => [],
    readFile: async (_o, _r, path, ref) => {
      reads.push({ path, ref });
      return files[`${ref}:${path}`] ?? null;
    },
    ...over,
  };
  const stderr: string[] = [];
  const deps: CheckDeps = {
    env: {},
    connect: async () => github,
    gitOrigin: async () => null,
    configRepo: async () => null,
    stderr: (line) => void stderr.push(line),
  };
  return { deps, reads, stderr };
}

const fakeLlm = (): LlmClient => ({
  classifyHunk: async () => ({ tier: 1, reason: "r", comments: [] }) as never,
  summarize: async () => "A summary",
});

describe("runCheck", () => {
  it("classifies via the arg repo and reports the tier and repo", async () => {
    const { deps } = setup();
    const out = await runCheck(opts({ noLlm: true }), deps);
    expect(out).toContain("TIER 1");
    expect(out).toContain("(o/r)");
  });

  it("reads .focal.yml at the base sha only", async () => {
    const { deps, reads } = setup();
    await runCheck(opts({ noLlm: true }), deps);
    expect(reads.filter((r) => r.path === ".focal.yml")).toEqual([{ path: ".focal.yml", ref: "base" }]);
  });

  describe("--policy", () => {
    const LOCAL = 'version: 1\ntiers:\n  1:\n    signals: []\n  3:\n    paths: ["src/**"]';
    const withLocal = (text: string | Error) => ({
      readLocalFile: vi.fn(async (_path: string) => {
        if (text instanceof Error) throw text;
        return text;
      }),
    });

    it("uses the local policy, never reads the base .focal.yml and prints a notice", async () => {
      const { deps, reads, stderr } = setup({ "base:.focal.yml": "version: 1\nllm: { mode: off }" });
      const readLocalFile = withLocal(LOCAL).readLocalFile;
      const out = await runCheck(opts({ noLlm: true, policyFile: "mine.yml" }), { ...deps, readLocalFile });
      expect(readLocalFile).toHaveBeenCalledWith("mine.yml");
      expect(reads.filter((r) => r.path === ".focal.yml")).toEqual([]);
      expect(stderr).toContain("Using local policy mine.yml instead of the repo's .focal.yml");
      expect(out).not.toContain("TIER 1");
    });

    it("sanitises the file path in the notice", async () => {
      const { deps, stderr } = setup();
      await runCheck(opts({ noLlm: true, policyFile: "a\u001b[31mb.yml" }), { ...deps, ...withLocal(LOCAL) });
      expect(stderr[0]).not.toContain("\u001b");
    });

    it("maps an invalid local policy to exit 2", async () => {
      const { deps } = setup();
      const err = await runCheck(opts({ noLlm: true, policyFile: "p.yml" }), {
        ...deps,
        ...withLocal("version: 2"),
      }).catch((e: unknown) => e);
      expect((err as CliError).exitCode).toBe(2);
    });

    it("maps an unreadable file to exit 1 without the raw error", async () => {
      const { deps } = setup();
      const err = await runCheck(opts({ noLlm: true, policyFile: "p.yml" }), {
        ...deps,
        ...withLocal(new Error("ENOENT: /secret/path")),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).exitCode).toBe(1);
      expect((err as CliError).message).toBe("Cannot read policy file p.yml");
    });
  });

  it("maps an invalid .focal.yml to exit 2 with the policy error", async () => {
    const { deps } = setup({ "base:.focal.yml": "version: 2\nbogus: true" });
    const err = await runCheck(opts({ noLlm: true }), deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(2);
    expect((err as CliError).message).toContain(".focal.yml is invalid");
  });

  it("--no-llm never creates a client and is not degraded", async () => {
    const { deps, stderr } = setup();
    const createLlm = vi.fn();
    const out = await runCheck(opts({ noLlm: true, json: true }), { ...deps, createLlm });
    expect(createLlm).not.toHaveBeenCalled();
    expect((JSON.parse(out) as { degraded: unknown[] }).degraded).toEqual([]);
    expect(stderr).toEqual([]);
  });

  it("sanitises the model name from .focal.yml in the progress line", async () => {
    const model = "evil\u001b]0;PWNED\u0007\u001b[2Jmodel";
    const { deps, stderr } = setup({ "base:.focal.yml": `version: 1\nllm:\n  model: ${JSON.stringify(model)}\n` });
    await runCheck(opts(), { ...deps, createLlm: () => fakeLlm() });
    expect(stderr[0]).toMatch(/^Classifying with anthropic\//);
    expect(stderr[0]).not.toContain("\x1b");
    expect(stderr[0]).not.toContain("\x07");
  });

  it("announces the provider and hunk count on stderr when an LLM is used", async () => {
    const { deps, stderr } = setup();
    const createLlm = vi.fn(() => fakeLlm());
    await runCheck(opts(), { ...deps, createLlm });
    expect(createLlm).toHaveBeenCalledOnce();
    expect(stderr[0]).toBe("Classifying with anthropic/claude-opus-5-5...");
    expect(stderr[1]).toBe("Classified 1 hunk");
  });

  it("reads file contents at the head sha", async () => {
    const { deps, reads } = setup();
    await runCheck(opts({ noLlm: true }), deps);
    const contentReads = reads.filter((r) => r.path === "src/config.ts");
    expect(contentReads.length).toBeGreaterThan(0);
    expect(contentReads.every((r) => r.ref === "head")).toBe(true);
  });

  it("passes a findFiles that globs the head tree", async () => {
    const listFiles = vi.fn(async () => ["backend/prisma/schema.prisma", "README.md", "app/.hidden/schema.prisma"]);
    const { deps } = setup({}, { listFiles });
    let found: string[] = [];
    await runCheck(opts({ noLlm: true }), {
      ...deps,
      classifyImpl: async (input) => {
        found = await input.findFiles!("**/schema.prisma");
        return classify(input);
      },
    });
    expect(found).toEqual(["backend/prisma/schema.prisma", "app/.hidden/schema.prisma"]);
    expect(listFiles).toHaveBeenCalledWith("o", "r", "head");
  });

  it("skips schema discovery with one stderr line when listFiles fails", async () => {
    const listFiles = async () => {
      throw Object.assign(new Error("secret raw text"), { status: 404 });
    };
    const { deps, stderr } = setup({}, { listFiles });
    const found: string[][] = [];
    const out = await runCheck(opts({ noLlm: true }), {
      ...deps,
      classifyImpl: async (input) => {
        found.push(await input.findFiles!("**/schema.prisma"), await input.findFiles!("**/schema.prisma"));
        return classify(input);
      },
    });
    expect(out).toContain("TIER 1");
    expect(found).toEqual([[], []]);
    expect(stderr).toEqual(["Could not list repository files; skipping schema discovery."]);
  });

  it("maps read errors during classify to a rate limit CliError", async () => {
    const { deps } = setup(
      {},
      {
        readFile: async (_o, _r, path) => {
          if (path === ".focal.yml") return null;
          throw Object.assign(new Error("secret raw text"), {
            status: 403,
            response: { headers: { "x-ratelimit-remaining": "0" } },
          });
        },
      },
    );
    const err = await runCheck(opts({ noLlm: true }), deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(1);
    expect((err as CliError).message).toMatch(/rate limit/);
    expect((err as CliError).message).not.toContain("secret raw text");
  });

  it("warns once when the policy wants an LLM but no client is available", async () => {
    const { deps, stderr } = setup();
    await runCheck(opts(), { ...deps, createLlm: () => null });
    expect(stderr).toEqual(["No credentials for anthropic; running rules only. Use --no-llm to silence."]);
  });

  it("stays quiet when the policy turns the LLM off", async () => {
    const { deps, stderr } = setup({ "base:.focal.yml": "version: 1\nllm:\n  mode: off\n" });
    await runCheck(opts(), { ...deps, createLlm: () => null });
    expect(stderr).toEqual([]);
  });

  it("propagates non-GitHub classify failures unchanged", async () => {
    const { deps } = setup();
    const boom = new TypeError("boom");
    const err = await runCheck(opts({ noLlm: true }), {
      ...deps,
      classifyImpl: async () => {
        throw boom;
      },
    }).catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(formatFatal(err, [])).toEqual({ message: "focal: boom", exitCode: 1 });
  });

  it("resolves the target before connecting to GitHub", async () => {
    const { deps } = setup();
    const connect = vi.fn(deps.connect);
    const err = await runCheck(opts({ prArg: "7" }), { ...deps, connect }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(/repo/i);
    expect(connect).not.toHaveBeenCalled();
    await runCheck(opts({ noLlm: true }), { ...deps, connect });
    expect(connect).toHaveBeenCalledOnce();
  });

  it("sanitises escape sequences from .focal.yml errors", async () => {
    const { deps } = setup({ "base:.focal.yml": 'version: 1\n"\\e]0;PWNED\\a\\e[2J": 1\n' });
    const err = await runCheck(opts({ noLlm: true }), deps).catch((e: unknown) => e);
    const { message, exitCode } = formatFatal(err, []);
    expect(exitCode).toBe(2);
    expect(message).toContain("Unrecognized key");
    expect(message).not.toContain("PWNED");
    expect(message).not.toContain("\x1b");
    expect(message).not.toContain("\x07");
    expect(message).toContain("\n");
  });

  it("emits JSON with the repo", async () => {
    const { deps } = setup();
    const json = JSON.parse(await runCheck(opts({ json: true, noLlm: true }), deps)) as { repo: string; pr: number };
    expect(json.repo).toBe("o/r");
    expect(json.pr).toBe(7);
  });

  it("maps a 404 on getPr to a not found CliError", async () => {
    const { deps } = setup(
      {},
      {
        getPr: async () => {
          throw Object.assign(new Error("boom"), { status: 404 });
        },
      },
    );
    const err = await runCheck(opts({ noLlm: true }), deps).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(1);
    expect((err as CliError).message).toMatch(/not found/i);
  });
});

describe("formatFatal", () => {
  it("redacts secrets from unknown errors and maps them to exit 1", () => {
    const err = new Error("request failed with token gho_secret\n    at stack");
    const { message, exitCode } = formatFatal(err, ["gho_secret"]);
    expect(exitCode).toBe(1);
    expect(message).not.toContain("gho_secret");
    expect(message).toMatch(/^focal: /);
    expect(message).not.toContain("\n");
  });

  it("keeps the CliError exit code and redacts its message", () => {
    const { message, exitCode } = formatFatal(new CliError("bad gho_secret", 2), ["gho_secret"]);
    expect(exitCode).toBe(2);
    expect(message).toBe("bad ***");
  });

  it("strips control characters from unknown errors", () => {
    expect(formatFatal(new Error("bad \x1b[2Jthing\x07"), []).message).toBe("focal: bad thing");
  });

  it("handles non-Error throws", () => {
    expect(formatFatal("gho_secret", ["gho_secret"])).toEqual({ message: "focal: ***", exitCode: 1 });
  });
});
