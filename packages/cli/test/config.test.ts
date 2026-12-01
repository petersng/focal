import { describe, expect, it } from "vitest";
import { configPath, loadUserConfig } from "../src/config.js";

describe("configPath", () => {
  it("uses XDG_CONFIG_HOME when set", () => {
    expect(configPath({ XDG_CONFIG_HOME: "/x" }, "/home/u")).toBe("/x/focal/config.yml");
  });
  it("defaults to ~/.config", () => {
    expect(configPath({}, "/home/u")).toBe("/home/u/.config/focal/config.yml");
  });
});

describe("loadUserConfig", () => {
  const reader = (text: string | null) => async () => text;

  it("returns {} when the file is missing", async () => {
    expect(await loadUserConfig("/c", reader(null))).toEqual({});
  });
  it("reads defaultRepo", async () => {
    expect(await loadUserConfig("/c", reader("defaultRepo: acme/api\n"))).toEqual({
      defaultRepo: "acme/api",
    });
  });
  it.each(["defaultRepo: [", "defaultRepo: not-a-repo", "repo: a/b"])("rejects %j with exit 2", async (text) => {
    await expect(loadUserConfig("/c", reader(text))).rejects.toMatchObject({ exitCode: 2 });
  });
  it("lists schema issues as path: message lines", async () => {
    const err = (await loadUserConfig("/c", reader("defaultRepo: not-a-repo")).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("\ndefaultRepo: ");
    expect(err.message).not.toContain('"path"');
  });
});
