import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { BRAND } from "@repo/contracts";

/**
 * Vitest global setup: every test of the run makes its temp folders in one folder of its own, removed when the run
 * ends. A test that forgets to clean up then leaves nothing in the system's temp folder (runs left hundreds of
 * thousands of folders there), and git never looks above that folder for a repository, so a `.git` in a parent of
 * the temp folder (`/tmp/.git`) can't make a plain test folder look like a checkout. The workers start after this
 * runs, so they inherit the variables.
 */
export default function setup(): () => void {
  const outer = tmpdir();
  const root = realpathSync.native(mkdtempSync(join(outer, `${BRAND.id}-tests-`)));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  // tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows.
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling ? `${root}${delimiter}${ceiling}` : root;
  return () => {
    // Only the run's own folder: the system's is shared with every other run on the machine.
    const stray = [join(root, ".git")].filter((path) => existsSync(path));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (stray.length) throw new Error(`A test made a repository in the temp folder: ${stray.join(", ")}`);
  };
}
