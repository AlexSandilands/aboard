import { DEFAULT_SETUP_GUIDE, T3_NOT_ANSWERING, t3OddAnswer, type SetupGuide, type SetupStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  guideRow,
  isGuidePlace,
  missingItems,
  nextPlace,
  notSetUp,
  offersT3,
  opensItself,
  placeBefore,
  resumeAt,
  segmentOf,
  stepsLeft,
  stepsOf,
  suggestsSetup,
} from "./setup.logic";

const NOTHING: SetupStatus = {
  agents: "missing",
  github: "missing",
  projects: "missing",
  sail: "missing",
  backup: "missing",
};
const UNKNOWN: SetupStatus = {
  agents: "unknown",
  github: "unknown",
  projects: "unknown",
  sail: "unknown",
  backup: "unknown",
};
const ALL: SetupStatus = { agents: "done", github: "done", projects: "done", sail: "done", backup: "done" };
const guide = (over: Partial<SetupGuide> = {}): SetupGuide => ({ ...DEFAULT_SETUP_GUIDE, ...over });

describe("a path's steps", () => {
  it("are the same on both, with Sail last where it starts the agents", () => {
    expect(stepsOf("me", NOTHING)).toEqual(["agents", "github", "projects"]);
    expect(stepsOf("sail", NOTHING)).toEqual(["agents", "github", "projects", "sail"]);
    expect(stepsOf("me", undefined)).toEqual(["agents", "github", "projects"]);
  });

  it("leave GitHub out where it is connected, unless that was done here", () => {
    const status = { ...NOTHING, github: "done" as const };
    expect(stepsOf("me", status)).toEqual(["agents", "projects"]);
    expect(stepsOf("me", status, true)).toEqual(["agents", "github", "projects"]);
    expect(stepsOf("me", { ...NOTHING, github: "unknown" })).toContain("github");
  });

  it("go on to the next that isn't done, and end when none is left", () => {
    const steps = stepsOf("sail", NOTHING);
    expect(nextPlace(steps, NOTHING)).toBe("agents");
    expect(nextPlace(steps, { ...NOTHING, github: "done", projects: "done" }, "agents")).toBe("sail");
    expect(nextPlace(steps, NOTHING, "sail")).toBe("end");
    // What was skipped before isn't come back to.
    expect(nextPlace(steps, { ...ALL, agents: "missing" }, "github")).toBe("end");
    expect(placeBefore(steps, "projects")).toBe("github");
    expect(placeBefore(steps, "agents")).toBe("choose");
  });

  it("are counted on the first question's cards", () => {
    expect(stepsLeft("sail", NOTHING)).toBe("4 short steps");
    expect(stepsLeft("sail", { ...ALL, sail: "missing" })).toBe("1 short step");
    expect(stepsLeft("me", { ...ALL, sail: "missing" })).toBe("All set up");
  });

  it("show in the header as done, skipped or to come", () => {
    const steps = stepsOf("me", NOTHING);
    expect(segmentOf("github", "github", steps, "done")).toBe("now");
    expect(segmentOf("agents", "github", steps, "missing")).toBe("skipped");
    expect(segmentOf("agents", "github", steps, "done")).toBe("done");
    expect(segmentOf("projects", "github", steps, "missing")).toBe("todo");
    expect(segmentOf("projects", "end", steps, "missing")).toBe("skipped");
    // Not known yet, it is no more skipped than done.
    expect(segmentOf("agents", "end", steps, "unknown")).toBe("todo");
  });
});

describe("opening the guide", () => {
  it("starts at the first question, and later at what is left", () => {
    expect(resumeAt(null, NOTHING)).toBe("choose");
    expect(resumeAt("me", { ...NOTHING, agents: "done" })).toBe("github");
    expect(resumeAt("me", ALL)).toBe("choose");
  });

  it("happens by itself once, and only with no agents and no projects", () => {
    expect(opensItself(guide(), NOTHING)).toBe(true);
    expect(opensItself(guide({ opened: true }), NOTHING)).toBe(false);
    expect(opensItself(guide({ path: "me" }), NOTHING)).toBe(false);
    expect(opensItself(guide(), { ...NOTHING, agents: "done" })).toBe(false);
    expect(opensItself(guide(), { ...NOTHING, projects: "done" })).toBe(false);
    expect(opensItself(guide(), { ...NOTHING, agents: "unknown" })).toBe(false);
    expect(opensItself(guide(), undefined)).toBe(false);
  });

  it("takes only its own places from the address", () => {
    expect(["choose", "agents", "end"].every(isGuidePlace)).toBe(true);
    expect(isGuidePlace("backup")).toBe(false);
    expect(isGuidePlace(undefined)).toBe(false);
  });
});

describe("what reminds of a missing step", () => {
  it("marks what is missing, Sail only once it starts the agents, and Backup always", () => {
    expect(missingItems(guide(), NOTHING)).toEqual(["agents", "github", "projects", "backup"]);
    expect(missingItems(guide({ path: "me" }), NOTHING)).not.toContain("sail");
    expect(missingItems(guide({ path: "sail" }), NOTHING)).toContain("sail");
    expect(missingItems(guide({ path: "sail" }), ALL)).toEqual([]);
  });

  it("says nothing of what isn't known yet, or to a device the server tells nothing", () => {
    expect(missingItems(guide({ path: "sail" }), UNKNOWN)).toEqual([]);
    expect(missingItems(guide(), undefined)).toEqual([]);
    expect(suggestsSetup(guide(), UNKNOWN)).toBe(false);
    expect(suggestsSetup(guide(), undefined)).toBe(false);
  });

  it("leaves out what the user silenced", () => {
    expect(missingItems(guide({ quiet: { github: true, backup: true } }), NOTHING)).toEqual(["agents", "projects"]);
    expect(missingItems(guide({ quiet: { github: false } }), NOTHING)).toContain("github");
  });

  it("suggests the guide on the board from two steps, Backup and the silenced not counted, until dismissed", () => {
    const two: SetupStatus = { ...ALL, agents: "missing", projects: "missing" };
    expect(suggestsSetup(guide(), two)).toBe(true);
    expect(suggestsSetup(guide({ buttonDismissed: true }), two)).toBe(false);
    expect(suggestsSetup(guide({ quiet: { projects: true } }), two)).toBe(false);
    expect(suggestsSetup(guide(), { ...ALL, agents: "missing", backup: "missing" })).toBe(false);
    expect(suggestsSetup(guide(), { ...ALL, agents: "missing", sail: "missing" })).toBe(false);
    expect(suggestsSetup(guide({ path: "sail" }), { ...ALL, agents: "missing", sail: "missing" })).toBe(true);
  });

  it("lists at the end what is known to be missing", () => {
    expect(notSetUp(["agents", "github"], { ...NOTHING, agents: "unknown" })).toEqual(["github"]);
  });

  it("names what is left on the row in Settings", () => {
    expect(guideRow(guide(), NOTHING).button).toBe("Start");
    expect(guideRow(guide({ path: "me" }), { ...NOTHING, agents: "done" })).toEqual({
      button: "Continue",
      text: "Still to do: GitHub, Projects.",
    });
    expect(guideRow(guide({ path: "me" }), ALL)).toEqual({
      button: "Open",
      text: "Every step is done. Open it to change how you use the board.",
    });
    // One that can't be said yet is no more done than missing.
    expect(guideRow(guide({ path: "me" }), { ...ALL, agents: "unknown" })).toEqual({
      button: "Open",
      text: "Not known yet: Agents.",
    });
  });
});

describe("installing T3 Code", () => {
  it("is offered where it doesn't run, not where it runs and doesn't answer", () => {
    expect(offersT3({ t3: { state: "not-running", detail: null } })).toBe(true);
    expect(offersT3({ t3: { state: "not-running", detail: T3_NOT_ANSWERING } })).toBe(false);
    expect(offersT3({ t3: { state: "not-running", detail: t3OddAnswer() } })).toBe(false);
    expect(offersT3({ t3: { state: "connected", detail: null } })).toBe(false);
    expect(offersT3({ t3: null })).toBe(false);
  });
});
