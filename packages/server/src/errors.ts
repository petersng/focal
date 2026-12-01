/** An error whose status and message are safe to show the client. */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
    message: string,
  ) {
    super(message);
  }
}

/** The user's GitHub authorization is gone; the client must log in again. */
export class SessionExpiredError extends HttpError {
  constructor() {
    super(401, "Session expired");
  }
}
