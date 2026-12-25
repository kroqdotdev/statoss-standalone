/** A failure the CLI reports as a line of text, with the exit code it ends on. */
export class CliError extends Error {
  readonly exitCode: number;
  /** The HTTP status StatOSS answered with, when it was an answer. */
  readonly status?: number;

  constructor(message: string, exitCode = 1, status?: number) {
    super(message);
    this.exitCode = exitCode;
    this.status = status;
  }
}
