import type { Reporter } from "vitest/node";

/**
 * Makes Vitest's exit code say only that something went wrong besides the tests. It is 1 for a failed test too, so a
 * test that fails now and then would hide an error between the tests, in a setup's teardown or as Vitest closes. The
 * code is set just before the results are reported: a failed test's is cleared here, and what comes later sets it again.
 * Which tests failed is in the JSON report.
 */
export default class ExitCodeReporter implements Reporter {
  onTestRunEnd(...[, errors, reason]: Parameters<NonNullable<Reporter["onTestRunEnd"]>>): void {
    if (reason === "failed" && errors.length === 0) process.exitCode = undefined;
  }
}
