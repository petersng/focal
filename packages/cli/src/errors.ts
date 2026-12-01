/** An error with a user-facing message and the process exit code to use. */
export class CliError extends Error {
  override name = "CliError";
  constructor(
    message: string,
    readonly exitCode: 1 | 2 = 1,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Usage error (exit 1). */
export const usage = (message: string) => new CliError(message, 1);
