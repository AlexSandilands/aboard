/**
 * Decides what the full run of a commit has to do, as the outputs of its first job, and splits the tests over the
 * machines: `node scripts/full-run/plan.ts <plan.json>`. Needs COMMIT, EVENT, GH_TOKEN and GH_REPO.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { git, tryGit } from "../check/git.ts";
import { isTest } from "../check/pick.ts";
import { fetchStore, readStored, STATE_FILE } from "../check/store.ts";
import { split } from "../check/vitest.ts";
import { hasGreenStatus } from "./github.ts";
import { planRun } from "./planning.ts";
import { readState } from "./state.ts";

/** Machines for the tests of each system. Starting a process is slow on Windows, and the tests start many. */
const LINUX_PARTS = 4;
const WINDOWS_PARTS = 6;

const [planFile] = process.argv.slice(2);
if (!planFile) throw new Error("Usage: node scripts/full-run/plan.ts <plan.json>");
const commit = git("rev-parse", "HEAD").trim();
fetchStore();
const state = readState(readStored(STATE_FILE)?.toString("utf8") ?? null);

const plan = planRun({
  commit,
  event: process.env.EVENT ?? "push",
  retryOf: process.env.RETRY_OF,
  state,
  green: hasGreenStatus(commit),
  // Asked now rather than read from the event: the run may have waited since.
  main: tryGit("ls-remote", "origin", "HEAD")?.split("\t")[0] || null,
  now: new Date(),
  changedSince: (since) => {
    if (tryGit("cat-file", "-e", `${since}^{commit}`) === null) return null;
    return git("diff", "--name-only", "--no-renames", "-z", since, commit).split("\0").filter(Boolean);
  },
});

const tests = git("ls-files", "-z").split("\0").filter(isTest);
if (tests.length === 0) throw new Error("No test files found");
const parts = {
  linux: split(tests, LINUX_PARTS, state.seconds.linux),
  windows: split(tests, WINDOWS_PARTS, state.seconds.windows),
};
writeFileSync(planFile, JSON.stringify(parts));

const numbers = (list: unknown[]) => JSON.stringify(list.map((_, i) => i + 1));
const outputs = {
  run: plan.run,
  image: plan.run && plan.image,
  mac: plan.run && plan.mac,
  commit,
  linux: numbers(parts.linux),
  windows: numbers(parts.windows),
};
for (const [name, value] of Object.entries(outputs)) {
  appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/stdout", `${name}=${String(value)}\n`);
}
console.log(`${plan.run ? "Running" : "Not running"}: ${plan.why}. ${tests.length} test files.`);
