/**
 * The full run's verdict: judges it, writes the commit's status, and publishes the state and the test map
 * (docs/features/checks.md): `node scripts/full-run/verdict.ts <folder of the parts' results>`.
 * Needs NEEDS (`toJSON(needs)`), EVENT, RUN_URL, GH_TOKEN and GH_REPO. Ends with 1 when the run is red. Its output
 * `retry` is the commit when it is to be tried again, and else empty.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, ROOT, tryGit } from "../check/git.ts";
import { fetchStore, MAP_FILE, readStored, STATE_FILE, STORE_REF } from "../check/store.ts";
import { buildMap, packMap, type Recorded } from "../check/testMap.ts";
import { setStatus } from "./github.ts";
import { conclude, judgeRun, type Needs, nextState, retriesRun, takesOver } from "./judging.ts";
import type { PartResult } from "./run.ts";
import { readState } from "./state.ts";

const [folder] = process.argv.slice(2);
if (!folder) throw new Error("Usage: node scripts/full-run/verdict.ts <folder>");
const needs = JSON.parse(process.env.NEEDS ?? "{}") as Needs;
const MAIN_REF = "refs/full-run/main";
const url = process.env.RUN_URL ?? "";
const commit = git("rev-parse", "HEAD").trim();
const at = new Date().toISOString();

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const parts = existsSync(folder) ? readdirSync(folder).map((name) => join(folder, name)) : [];
const results = parts
  .map((part) => join(part, "result.json"))
  .filter((path) => existsSync(path))
  .map((path) => readJson(path) as PartResult);
const verdict = judgeRun(needs, results);

const recorded = verdict.ok
  ? parts.flatMap((part) => {
      const from = join(part, "recorded");
      return existsSync(from) ? readdirSync(from).flatMap((name) => readJson(join(from, name)) as Recorded[]) : [];
    })
  : [];
// Without a map, pull requests would go on with an old one and nobody would know.
if (verdict.ok && recorded.length === 0) {
  verdict.ok = false;
  verdict.failures.push("linux: no test map was recorded");
}

let retry = false;
const summary = verdict.ok
  ? `${verdict.tests} tests on Linux and Windows passed`
  : `${verdict.failures.length} failed: ${verdict.failures[0]}`;
conclude(verdict.ok, {
  keep: () => {
    // A release's run can end beside main's. Each writes only over what it read, and reads again when it lost.
    for (let tries = 1; !store(); tries++) if (tries === 5) throw new Error(`${STORE_REF} could not be written`);
  },
  setStatus: () => setStatus(commit, verdict.ok, summary, url),
});

if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `retry=${retry ? commit : ""}\n`);

const lines = [
  `## Full run ${verdict.ok ? "passed" : "failed"}`,
  "",
  `\`${commit.slice(0, 9)}\`: ${summary}`,
  ...(verdict.failures.length > 0 ? ["", "Failed:", ...verdict.failures.map((failure) => `- ${failure}`)] : []),
  ...(retry ? ["", "GitHub had no machine for it, so it starts again."] : []),
  ...(verdict.unsteady.length > 0 ? ["", "Failed, then passed:", ...verdict.unsteady.map((file) => `- ${file}`)] : []),
];
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
process.exitCode = verdict.ok ? 0 : 1;

function store(): boolean {
  fetchStore();
  if (tryGit("fetch", "--quiet", "--no-tags", "origin", `+HEAD:${MAIN_REF}`) === null) return false;
  const old = tryGit("rev-parse", "--verify", "--quiet", STORE_REF)?.trim() ?? "";
  const state = readState(readStored(STATE_FILE)?.toString("utf8") ?? null);
  const history = {
    main: MAIN_REF,
    isBehind: (one: string, other: string) => tryGit("merge-base", "--is-ancestor", one, other) !== null,
  };
  const next = nextState(state, { commit, at, url, verdict, needs, results, history });
  retry = retriesRun(next, { commit, event: process.env.EVENT ?? "push", main: git("rev-parse", MAIN_REF).trim() });
  const isNewest = takesOver(commit, state.green?.commit ?? null, history);
  const map =
    verdict.ok && isNewest ? packMap(buildMap(recorded, next.seconds.linux, { commit, at })) : readStored(MAP_FILE);
  if (map) console.log(`Test map: ${Math.round(map.length / 1024)} KB`);

  const scratch = mkdtempSync(join(tmpdir(), "store-"));
  const contents = { [STATE_FILE]: Buffer.from(`${JSON.stringify(next, null, 1)}\n`), ...(map && { [MAP_FILE]: map }) };
  const tree = Object.entries(contents).map(([name, content]) => {
    writeFileSync(join(scratch, name), content);
    return `100644 blob ${git("hash-object", "-w", "--no-filters", join(scratch, name)).trim()}\t${name}\n`;
  });
  const id = execFileSync("git", ["mktree"], { cwd: ROOT, input: tree.join(""), encoding: "utf8" }).trim();
  const who = ["-c", "user.name=github-actions[bot]", "-c", "user.email=github-actions[bot]@users.noreply.github.com"];
  const made = git(...who, "commit-tree", id, "-m", `Full run of ${commit}`).trim();
  // The store is always one commit, so a write replaces it.
  return tryGit("push", "--quiet", `--force-with-lease=${STORE_REF}:${old}`, "origin", `${made}:${STORE_REF}`) !== null;
}
