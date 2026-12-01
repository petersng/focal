import { vi } from "vitest";

type Handler = (init?: RequestInit) => Response | Promise<Response>;

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Stubs fetch with exact `METHOD /path` routes. Unmatched requests throw so tests fail loudly. */
export function mockFetch(routes: Record<string, Handler>) {
  const calls: Array<{ key: string; body: unknown }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "http://x");
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push({ key, body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined });
    const h = routes[key];
    if (!h) throw new Error(`unexpected fetch ${key}`);
    return h(init);
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}
