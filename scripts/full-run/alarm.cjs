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
git("fetch", "--quiet", "--no-tags", "origin", `+HEAD:${main}`);
const now = Date.now();

const store = "refs/full-run/latest";
const isOld = (seconds) => now - Number(seconds) * 1000 > SILENT_HOURS * HOUR;
if (git("ls-remote", "origin", store) === "") {
  const began = git("log", "--format=%ct", "--diff-filter=A", main, "--", ".github/workflows/full-run.yml").trim();
  if (began && isOld(began.split("\n")[0])) {
    print({ key: "silent:never", kind: "silent", what: "No full run has left a result yet", url: "", failures: [] });
  }
} else {
  git("fetch", "--quiet", "--no-tags", "origin", `+${store}:${store}`);
  const state = JSON.parse(git("cat-file", "blob", `${store}:state.json`));
  const isBehind = (commit, other) => works("merge-base", "--is-ancestor", commit, other);
  const green = state.green?.commit ?? null;
  // A release runs older commits too, which say nothing about main as it is now.
  const ofMain = state.runs.filter(({ commit }) => isBehind(commit, main));
  // Newest first. Only a green run of the same commit or a later one answers a red one: a release's run of an older
  // commit can end green after it.
  const red = ofMain.filter(
    ({ commit, ok }, i) =>
      !ok &&
      !(green && commit !== green && isBehind(commit, green)) &&
      !ofMain.slice(0, i).some((later) => later.ok && isBehind(commit, later.commit)),
  );
  if (red.length > 0) {
    const [{ commit, url, failures }] = red;
    const began = Date.parse(red.at(-1).at);
    const same = createHash("sha256")
      .update(failures.toSorted((a, b) => (a < b ? -1 : 1)).join("\n"))
      .digest("hex")
      .slice(0, 8);
    print({
      key: `red:${green?.slice(0, 12) ?? "never"}:${same}:${Math.floor((now - began) / (LOOK_AGAIN_HOURS * HOUR))}`,
      kind: "red",
      // The same for as long as main stays red, whatever else fails meanwhile: the one task is found by it.
      spell: `red since ${green?.slice(0, 12) ?? "the start"}`,
      what: `Main has been red since ${red.at(-1).at}`,
      commit,
      lastGreen: green,
      firstRed: red.at(-1).commit,
      url,
      failures,
    });
  }

  const unseen = git("log", "--format=%H %ct", main, "--not", ...ofMain.map(({ commit }) => commit)).trim();
  const oldest = unseen.split("\n").at(-1);
  if (oldest && isOld(oldest.split(" ")[1])) {
    const last = ofMain[0];
    print({
      key: `silent:${last?.commit.slice(0, 12) ?? "never"}:${last?.at ?? ""}`,
      kind: "silent",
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
      failures: [file],
    });
  }
}
