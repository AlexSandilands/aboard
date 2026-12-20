import { appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Notes for `afterFile.test.ts` which worker ran a test and whether its temp folder held a repository, and says
 * whether it did.
 */
export function seen(test: string): boolean {
  const stray = existsSync(join(tmpdir(), ".git"));
  appendFileSync(
    process.env.AFTER_FILE_SEEN ?? "",
    `${JSON.stringify({ test, worker: process.env.VITEST_POOL_ID, stray })}\n`,
  );
  return stray;
}
