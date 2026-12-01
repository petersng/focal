import { describe, expect, it, vi } from "vitest";
import { ApiError, getJson, postJson } from "../src/api.js";
import { json, mockFetch } from "./fetch.js";

function stubLocation() {
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, assign });
  return assign;
}

describe("api client", () => {
  it("returns JSON and sends JSON bodies", async () => {
    const { calls } = mockFetch({ "GET /api/me": () => json({ login: "a" }), "POST /api/x": () => json({ ok: 1 }) });
    expect(await getJson("/api/me")).toEqual({ login: "a" });
    expect(await postJson("/api/x", { a: 1 })).toEqual({ ok: 1 });
    expect(calls[1]).toEqual({ key: "POST /api/x", body: { a: 1 } });
  });

  it("throws ApiError with the server's message", async () => {
    mockFetch({ "GET /api/x": () => json({ error: "Re-run is limited to once a minute" }, 429) });
    await expect(getJson("/api/x")).rejects.toMatchObject({
      status: 429,
      message: "Re-run is limited to once a minute",
    });
  });

  it("falls back to a generic message for non-JSON errors", async () => {
    mockFetch({ "GET /api/x": () => new Response("<html>", { status: 502 }) });
    await expect(getJson("/api/x")).rejects.toMatchObject({ status: 502, message: "Request failed (502)" });
  });

  it("redirects to login on 401 once, then stops to avoid a loop", async () => {
    const assign = stubLocation();
    mockFetch({ "GET /api/me": () => json({ error: "Not logged in" }, 401) });
    await expect(getJson("/api/me")).rejects.toBeInstanceOf(ApiError);
    expect(assign).toHaveBeenCalledWith("/auth/login");
    await expect(getJson("/api/me")).rejects.toBeInstanceOf(ApiError);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("redirects again once the guard window has passed", async () => {
    const assign = stubLocation();
    sessionStorage.setItem("focal.loginAt", String(Date.now() - 31_000));
    mockFetch({ "GET /api/me": () => json({ error: "Not logged in" }, 401) });
    await expect(getJson("/api/me")).rejects.toBeInstanceOf(ApiError);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});
