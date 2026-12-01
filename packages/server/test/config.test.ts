import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const key = Buffer.alloc(32, 7).toString("base64");
const env = {
  DATABASE_URL: "postgres://x",
  FOCAL_BASE_URL: "https://focal.example.com/",
  FOCAL_SECRET_KEY: key,
  FOCAL_ALLOWED_ORGS: "acme, other",
  GITHUB_APP_ID: "123",
  GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----\\nabc\\n-----END KEY-----",
  GITHUB_CLIENT_ID: "Iv1.abc",
  GITHUB_CLIENT_SECRET: "shh",
  ANTHROPIC_API_KEY: "sk-ant",
};

describe("loadConfig", () => {
  it("parses and normalises", () => {
    const c = loadConfig(env);
    expect(c.baseUrl).toBe("https://focal.example.com");
    expect(c.allowedOrgs).toEqual(["acme", "other"]);
    expect(c.githubPrivateKey).toBe("-----BEGIN KEY-----\nabc\n-----END KEY-----");
    expect(c.secretKey).toHaveLength(32);
    expect(c.port).toBe(10000);
    expect(c.secrets).toEqual(expect.arrayContaining(["shh", "sk-ant", key]));
  });

  it("normalises the base URL and allowed orgs the way browsers and GitHub compare them", () => {
    const c = loadConfig({
      ...env,
      FOCAL_BASE_URL: "https://Focal.Example.com:443/",
      FOCAL_ALLOWED_ORGS: "Acme, LayerX",
    });
    expect(c.baseUrl).toBe("https://focal.example.com");
    expect(c.allowedOrgs).toEqual(["acme", "layerx"]);
  });

  it("names every missing variable", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL.*FOCAL_BASE_URL.*FOCAL_SECRET_KEY/s);
  });

  it("rejects a short secret key and a non-https base URL", () => {
    expect(() => loadConfig({ ...env, FOCAL_SECRET_KEY: "c2hvcnQ=" })).toThrow(/FOCAL_SECRET_KEY/);
    expect(() => loadConfig({ ...env, FOCAL_BASE_URL: "http://focal.example.com" })).toThrow(/FOCAL_BASE_URL/);
    expect(loadConfig({ ...env, FOCAL_BASE_URL: "http://localhost:3000" }).baseUrl).toBe("http://localhost:3000");
  });

  it("requires FOCAL_ALLOWED_ORGS and treats * as any account", () => {
    expect(() => loadConfig({ ...env, FOCAL_ALLOWED_ORGS: "" })).toThrow(/FOCAL_ALLOWED_ORGS/);
    expect(() => loadConfig({ ...env, FOCAL_ALLOWED_ORGS: undefined })).toThrow(/FOCAL_ALLOWED_ORGS/);
    expect(loadConfig({ ...env, FOCAL_ALLOWED_ORGS: "*" }).allowedOrgs).toEqual([]);
  });

  it("rejects an FOCAL_ALLOWED_ORGS value with no logins", () => {
    for (const bad of [",", " , ", ",,"])
      expect(() => loadConfig({ ...env, FOCAL_ALLOWED_ORGS: bad }), bad).toThrow(/FOCAL_ALLOWED_ORGS/);
  });

  it("requires FOCAL_BASE_URL to be an origin", () => {
    for (const bad of [
      "https://focal.example.com/app",
      "https://focal.example.com/?x=1",
      "https://focal.example.com/#f",
      "not a url",
      "https://",
    ])
      expect(() => loadConfig({ ...env, FOCAL_BASE_URL: bad }), bad).toThrow(/FOCAL_BASE_URL/);
  });

  it("redacts the decoded private key as well as the raw value", () => {
    expect(loadConfig(env).secrets).toContain("-----BEGIN KEY-----\nabc\n-----END KEY-----");
  });
});
