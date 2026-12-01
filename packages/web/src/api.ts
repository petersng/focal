import { sessionStore } from "./storage.js";

export const LOGIN_GUARD_KEY = "focal.loginAt";
export const LOGIN_GUARD_MS = 30_000;

/** A failed API call. `message` is safe to show. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Sends the user to GitHub login unless we already did so in the last 30 s (prevents a redirect loop).
 * Without storage the guard only lasts for this call.
 */
function toLogin(): void {
  const last = Number(sessionStore.get(LOGIN_GUARD_KEY) ?? 0);
  if (Date.now() - last < LOGIN_GUARD_MS) return;
  sessionStore.set(LOGIN_GUARD_KEY, String(Date.now()));
  window.location.assign("/auth/login");
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (res.ok) return res;
  if (res.status === 401) toLogin();
  const message = await res
    .json()
    .then((b: unknown) =>
      typeof (b as { error?: unknown }).error === "string" ? (b as { error: string }).error : null,
    )
    .catch(() => null);
  throw new ApiError(res.status, message ?? `Request failed (${res.status})`);
}

/** GETs `path` and parses the JSON body. Throws `ApiError` on a non-2xx status; a 401 also starts the login redirect. */
export const getJson = async <T>(path: string): Promise<T> => (await request(path)).json() as Promise<T>;

/** GETs `path` and returns the body as text. Throws `ApiError` on a non-2xx status. */
export const getText = async (path: string): Promise<string> => (await request(path)).text();

/** POSTs `body` as JSON and parses the JSON response. Throws `ApiError` on a non-2xx status. */
export const postJson = async <T>(path: string, body: unknown): Promise<T> =>
  (
    await request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  ).json() as Promise<T>;
