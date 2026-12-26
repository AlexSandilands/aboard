import { existsSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { TestProject } from "vitest/node";
import { removeFolder } from "./removeFolder.ts";

declare module "vitest" {
  export interface ProvidedContext {
    /** The run's own temp folder, which `afterFile.ts` checks: never `tmpdir()`, which a test may point elsewhere. */
    tempRoot: string;
  }
}

/** The variables this setup sets, put back as they were when the run ends. */
const SET = ["TMPDIR", "TEMP", "TMP", "GIT_CEILING_DIRECTORIES"] as const;

/**
 * Vitest global setup: every test of the run makes its temp folders in one folder of its own, removed when the run
 * ends. A test that forgets to clean up then leaves nothing in the system's temp folder (runs left hundreds of
 * thousands of folders there), and git never looks above that folder for a repository, so a `.git` in a parent of
 * the temp folder (`/tmp/.git`) can't make a plain test folder look like a checkout. The workers start after this
 * runs, so they inherit the variables. Its name is short: a Unix socket's path has room for about a hundred bytes.
 */
export default function setup(project: TestProject): () => Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "t-")));
  const saved = Object.fromEntries(SET.map((key) => [key, process.env[key]]));
  // tmpdir() reads TMPDIR on POSIX and TEMP or TMP on Windows.
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = root;
  const ceiling = saved.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = ceiling ? `${root}${delimiter}${ceiling}` : root;
  project.provide("tempRoot", root);
  return async () => {
    // The run's folder and each worker's in it (`afterFile.ts`): one failure for the run, whichever test made it.
    const folders = [root, ...readdirSync(root).map((name) => join(root, name))];
    const strays = folders.map((folder) => join(folder, ".git")).filter((stray) => existsSync(stray));
    await removeFolder(root);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (strays.length) throw new Error(`A test made a repository in the run's temp folder: ${strays.join(", ")}`);
  };
}
