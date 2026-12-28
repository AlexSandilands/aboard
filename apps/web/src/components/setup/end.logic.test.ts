import { SAIL_FIX_PRS, SAIL_REVIEW_PRS, SAIL_START_PLANNED } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { type EndFacts, endWords, folderToAsk } from "./end.logic";

const app = { title: "Shop", repository: "github.com/you/shop" };
const plain = { title: "Notes", repository: null, onMachine: { machineId: "m1", folder: "/home/you/notes" } };
/** Pushed somewhere since it was added: the board keeps it by its folder still. */
const pushed = { ...plain, title: "Site", onMachine: { ...plain.onMachine, remote: "github.com/you/site" } };
const facts = (over: Partial<EndFacts> = {}): EndFacts => ({
  path: "sail",
  agents: "done",
  github: "done",
  agent: "Codex",
  projects: [app],
  folderInGit: false,
  on: [SAIL_START_PLANNED, SAIL_REVIEW_PRS, SAIL_FIX_PRS],
  atOnce: 5,
  paused: false,
  ...over,
});
const last = (over: Partial<EndFacts>) => endWords(facts(over)).next.at(-1);

describe("the setup guide's end", () => {
  it("asks for the first task, in the project that is there", () => {
    expect(endWords(facts({ path: "me" })).line).toBe(
      "Now give the board its first task. Paste this to Codex in Shop:",
    );
    expect(endWords(facts({ path: "me", projects: [], agent: null })).line).toBe(
      "Now give the board its first task. Paste this to your agent in any project:",
    );
    expect(endWords(facts({ projects: [plain, app] })).line).toContain("in a project, such as Shop");
    expect(endWords(facts({ agents: "missing" })).title).toBe("Connect an agent first");
  });

  it("mentions the flag only where Sail starts tasks", () => {
    expect(endWords(facts()).prompt).toContain("flag it for Sail");
    expect(endWords(facts({ on: [SAIL_REVIEW_PRS] })).prompt).toBe(
      "Plan a task on the board with me, then build it and open a pull request: …",
    );
  });

  it("promises no pull request without a repository or GitHub", () => {
    for (const over of [{ projects: [plain] }, { github: "missing" as const }]) {
      expect(endWords(facts({ on: [SAIL_REVIEW_PRS], ...over })).prompt).not.toContain("pull request");
      expect(last({ on: [SAIL_REVIEW_PRS], ...over })).toBe(
        "Your agent does the work itself, until Sail may start tasks.",
      );
    }
  });

  it("says how many agents work at once, and where only one can", () => {
    expect(last({})).toBe("Sail starts it within a minute. It has up to 5 agents going at once.");
    expect(last({ atOnce: 1 })).toContain("up to 1 agent going");
    expect(last({ projects: [app, plain] })).toContain("but only one in Notes");
    expect(last({ projects: [plain] })).toContain("one task at a time in Notes");
    expect(last({ projects: [] })).toBe("Sail starts it once you've added its project.");
  });

  it("doesn't take a project without an address for a folder without git", () => {
    const upTo = "Sail starts it within a minute. It has up to 5 agents going at once.";
    expect(last({ projects: [plain], folderInGit: true })).toBe(upTo);
    expect(last({ projects: [app, plain], folderInGit: true })).toBe(upTo);
    // Not known: nothing is said of it.
    expect(last({ projects: [plain], folderInGit: null })).toBe("Sail starts it within a minute.");
    expect(last({ projects: [app, plain], folderInGit: null })).toBe(upTo);
    // Of several, what is true of each.
    const several = `${upTo.slice(0, -1)}, but only one in a folder that has no git repository.`;
    for (const folderInGit of [true, false, null]) {
      expect(last({ projects: [plain, { ...plain, title: "Lab" }], folderInGit })).toBe(several);
      expect(last({ projects: [plain, app, { ...plain, title: "Lab" }], folderInGit })).toBe(several);
    }
    expect(folderToAsk([plain, plain])).toBeUndefined();
    // It has nowhere to open a pull request, git or not; one with a remote has.
    const prompt = (project: typeof plain) =>
      endWords(facts({ on: [SAIL_REVIEW_PRS], projects: [project], folderInGit: true })).prompt;
    expect(prompt(plain)).not.toContain("pull request");
    expect(prompt(pushed)).toContain("pull request");
    expect(last({ projects: [pushed], folderInGit: null })).toBe(upTo);
    expect(folderToAsk([app, pushed, plain])).toBe(plain);
  });

  it("says what Sail does with the agent's own work", () => {
    expect(last({ on: [SAIL_REVIEW_PRS] })).toBe("Your agent does the work, and Sail reviews its pull request.");
    expect(last({ on: [SAIL_REVIEW_PRS, SAIL_FIX_PRS] })).toContain("and fixes what it finds");
    expect(last({ on: [] })).toContain("until Sail may start tasks");
  });

  it("promises nothing while Sail is paused", () => {
    expect(last({ paused: true })).toBe("Sail is paused, so it starts the task once you resume it.");
    expect(last({ paused: true, on: [SAIL_REVIEW_PRS] })).toContain("once you resume it");
    expect(endWords(facts({ paused: true })).paused).toBe(true);
    expect(endWords(facts({ paused: true, path: "me" })).paused).toBe(false);
  });
});
