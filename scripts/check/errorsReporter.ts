import { writeFileSync } from "node:fs";
import type { Reporter } from "vitest/node";

/**
 * Leaves the errors that happened outside the tests in the file `ERRORS_TO` names, and an empty list when there were
 * none. Vitest's JSON report doesn't hold them, and its exit code is the same 1 that a failed test gives.
 */
export default class ErrorsReporter implements Reporter {
  onTestRunEnd(...[, errors]: Parameters<NonNullable<Reporter["onTestRunEnd"]>>): void {
    writeFileSync(process.env.ERRORS_TO!, JSON.stringify(errors.map(({ message }) => message.split("\n")[0])));
  }
}
