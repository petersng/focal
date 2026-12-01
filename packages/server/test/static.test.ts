import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db.js";
import { serveWeb } from "../src/static.js";
import { makeApp } from "./app.js";
import { FakeGitHub } from "./fake-github.js";

let root: string;
let app: Hono;
beforeAll(async () => {
  const parent = await mkdtemp(join(tmpdir(), "focal-web-"));
  root = join(parent, "dist");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(parent, "secret.js"), "TOP-SECRET");
  await writeFile(join(parent, "secret.json"), "TOP-SECRET");
  await writeFile(join(root, "index.html"), "<!doctype html><div id=root></div>");
  await writeFile(join(root, "assets", "app.js"), "console.log(1)");
  await writeFile(join(root, "secret.env"), "nope");
  app = new Hono();
  app.get("/api/*", (c) => c.json({ api: true }));
  app.use("*", serveWeb(root));
});

describe("serveWeb", () => {
  it("serves assets with a content type", async () => {
    const res = await app.request("/assets/app.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/javascript/);
  });

  it("falls back to index.html for app routes", async () => {
    const res = await app.request("/acme/app/pull/1");
    expect(await res.text()).toContain("id=root");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("never serves files outside the allowlist", async () => {
    expect(await (await app.request("/secret.env")).text()).toContain("id=root");
  });

  it("never serves files outside the root", async () => {
    const paths = [
      "/../secret.js",
      "/%2e%2e/secret.js",
      "/%2E%2E%2Fsecret.json",
      "/..%2fsecret.js",
      "/assets/../../secret.js",
      "/assets/..%2f..%2fsecret.json",
      "/assets/%2e%2e/%2e%2e/secret.js",
      "/%252e%252e/secret.js",
    ];
    for (const p of paths) {
      const res = await app.request(p);
      expect(await res.text(), p).not.toContain("TOP-SECRET");
    }
  });

  it("answers 404 for a missing asset or allowlisted file instead of index.html", async () => {
    for (const p of ["/assets/missing.js", "/assets/anything", "/missing.css", "/assets/app.js.map"]) {
      const res = await app.request(p);
      expect(res.status, p).toBe(404);
      expect(await res.text(), p).not.toContain("id=root");
    }
  });

  it("leaves /api and /auth to the API", async () => {
    expect(await (await app.request("/api/x")).json()).toEqual({ api: true });
    expect((await app.request("/auth/nope")).status).toBe(404);
    expect(await (await app.request("/api")).json()).toEqual({ api: true });
    expect((await app.request("/auth")).status).toBe(404);
  });

  it("caches assets as immutable", async () => {
    const res = await app.request("/assets/app.js");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });
});

describe("serveWeb through createApp", () => {
  it("applies the security headers to static responses", async () => {
    const { app: full } = makeApp({} as Db, new FakeGitHub(), { webRoot: root });
    const res = await full.request("/acme/app/pull/1");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
  });
});
