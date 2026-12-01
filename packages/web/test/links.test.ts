import { describe, expect, it } from "vitest";
import { githubFilesUrl, githubFileUrl } from "../src/links.js";

const PR = "https://github.com/acme/app/pull/1";
const SHA = "abcdef1234567";

describe("links", () => {
  it("builds files and blob URLs for a plain PR URL", () => {
    expect(githubFilesUrl(PR)).toBe(`${PR}/files`);
    expect(githubFileUrl(PR, SHA, "src/a.ts", 2, 4)).toBe(`https://github.com/acme/app/blob/${SHA}/src/a.ts#L2-L4`);
  });

  it("rejects non-GitHub hosts, http, and trailing paths", () => {
    for (const url of ["https://evil.com/acme/app/pull/1", "http://github.com/acme/app/pull/1", `${PR}/files`]) {
      expect(githubFilesUrl(url)).toBeNull();
      expect(githubFileUrl(url, SHA, "a.ts", 1, 1)).toBeNull();
    }
  });

  it("rejects a bad SHA and encodes special path characters", () => {
    expect(githubFileUrl(PR, "not-a-sha", "a.ts", 1, 1)).toBeNull();
    expect(githubFileUrl(PR, SHA, "d#r/a?b.ts", 1, 1)).toBe(
      `https://github.com/acme/app/blob/${SHA}/d%23r/a%3Fb.ts#L1-L1`,
    );
  });
});
