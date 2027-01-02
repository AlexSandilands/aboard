/**
 * Says when main needs someone: the check script of the board's automation **Main is red** (docs/features/checks.md).
 * That automation holds a copy of this file, so it stands alone: after a change here, propose it there too. It prints
 * one line for each thing to look at, and nothing while all is well. The board starts one agent for each `key`, once.
 */
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");

const { project } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const HOUR = 60 * 60 * 1000;
/** A commit of main this old with no full run since: the runs have stopped. */
const SILENT_HOURS = 3;
/** While main stays red, a look every so often finds a fix that was merged and didn't help. */
const LOOK_AGAIN_HOURS = 6;
/** And while the runs stay stopped. */
const STILL_SILENT_HOURS = 24;
const UNSTEADY_RUNS = 3;
const UNSTEADY_OF = 20;

const git = (...args) =>
  execFileSync("git", args, {
    cwd: project.path,
    encoding: "utf8",
    maxBuffer: 1 << 26,
    stdio: ["ignore", "pipe", "pipe"],
  });
const works = (...args) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};
/**
 * One that talks to the remote. Three failed checks in a row pause the automation, and a check that works in between
 * starts the count again. A dropped connection is tried again first. What trying again can't fix fails at once.
 */
const PERMANENT =
  /does not appear to be a git repository|repository not found|permission denied|authentication failed/i;
const remote = (...args) => {
  for (const wait of [10, 30, 0]) {
    try {
      return execFileSync("git", args, {
        cwd: project.path,
        encoding: "utf8",
        maxBuffer: 1 << 26,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (error) {
      if (wait === 0 || PERMANENT.test(String(error.stderr))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait * 1000);
    }
  }
};
/** The board refuses all that a check printed when one line is over 10,000 characters. */
const LINE_MAX = 9_000;
const print = ({ failures, ...item }) => {
  const named = failures.map((failure) => (failure.length > 300 ? `${failure.slice(0, 300)}…` : failure));
  const line = () => JSON.stringify({ ...item, failures: named, left: failures.length - named.length });
  while (line().length > LINE_MAX) named.pop();
  console.log(line());
};

// Failing here fails the check, which the board shows: a watcher that can't see must not look like a quiet one.
const main = "refs/full-run/main";
remote("fetch", "--quiet", "--no-tags", "origin", `+HEAD:${main}`);
const now = Date.now();
/** How many whole periods have passed since then, for a key that is to come round again. Never below 0: clocks differ. */
const periods = (since, hours) => Math.max(0, Math.floor((now - since) / (hours * HOUR)));

const store = "refs/full-run/latest";
const isOld = (seconds) => now - Number(seconds) * 1000 > SILENT_HOURS * HOUR;
if (remote("ls-remote", "origin", store) === "") {
  const began = git("log", "--format=%ct", "--diff-filter=A", main, "--", ".github/workflows/full-run.yml").trim();
  if (began && isOld(began.split("\n")[0])) {
    print({
      key: `silent:never:${periods(Number(began.split("\n")[0]) * 1000, STILL_SILENT_HOURS)}`,
      kind: "silent",
      spell: "silent from the start",
      what: "No full run has left a result yet",
      url: "",
      failures: [],
    });
  }
} else {
  remote("fetch", "--quiet", "--no-tags", "origin", `+${store}:${store}`);
  const state = JSON.parse(git("cat-file", "blob", `${store}:state.json`));
  const isBehind = (commit, other) => works("merge-base", "--is-ancestor", commit, other);
  // A release runs older commits too, which say nothing about main as it is now.
  const ofMain = state.runs.filter(({ commit }) => isBehind(commit, main));
  // The verdict keeps the spell, from its first red run until a green one answers it (scripts/full-run/judging.ts).
  if (state.red) {
    const { since, first, commit, url, failures } = state.red;
    const same = createHash("sha256")
      .update(failures.toSorted((a, b) => (a < b ? -1 : 1)).join("\n"))
      .digest("hex")
      .slice(0, 8);
    print({
      key: `red:${since}:${same}:${periods(Date.parse(since), LOOK_AGAIN_HOURS)}`,
      kind: "red",
      // The same for as long as main stays red, whatever else fails meanwhile: the one task is found by it.
      spell: `red since ${since}`,
      what: `Main has been red since ${since}`,
      commit,
      lastGreen: state.green?.commit ?? null,
      firstRed: first,
      // When the newest red run ended: a fix that came after it hasn't been judged yet.
      judged: state.runs.find((run) => run.url === url && run.commit === commit)?.at ?? null,
      url,
      failures,
    });
  }

  const unseen = git("log", "--format=%H %ct", main, "--not", ...ofMain.map(({ commit }) => commit)).trim();
  const oldest = unseen.split("\n").at(-1);
  if (oldest && isOld(oldest.split(" ")[1])) {
    const last = ofMain[0];
    print({
      key: `silent:${last?.commit.slice(0, 12) ?? "never"}:${last?.at ?? ""}:${periods(Number(oldest.split(" ")[1]) * 1000, STILL_SILENT_HOURS)}`,
      kind: "silent",
      // The same until a full run ends, as a red spell's is.
      spell: last ? `silent since ${last.at}` : "silent from the start",
      what: `Main has moved, and no full run has ended since ${last?.at ?? "the start"}`,
      commit: oldest.split(" ")[0],
      url: last?.url ?? "",
      failures: [],
    });
  }

  const times = new Map();
  for (const run of state.runs.slice(0, UNSTEADY_OF))
    for (const file of run.unsteady) times.set(file, [...(times.get(file) ?? []), run.url]);
  for (const [file, urls] of times) {
    if (urls.length < UNSTEADY_RUNS) continue;
    print({
      // Once a month for each file, should it come back.
      key: `unsteady:${file}:${new Date(now).toISOString().slice(0, 7)}`.slice(0, 200),
      kind: "unsteady",
      what: `${file} failed and then passed in ${urls.length} of the last ${Math.min(UNSTEADY_OF, state.runs.length)} full runs`,
      url: urls[0],
      urls,
      failures: [file],
    });
  }
}
