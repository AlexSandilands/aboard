import { describe, expect, it } from "vitest";
import { settingsIndex, settingsLocation } from "./settingsIndex.logic";
import {
  askEntries,
  activeOption,
  initialActive,
  optionAt,
  isSearchShortcut,
  looksLikeQuestion,
  moveResult,
  searchSettings,
} from "./settingsSearch.logic";

const entries = settingsIndex();
const ids = (query: string, limit?: number) => searchSettings(entries, query, limit).map((entry) => entry.id);

describe("searchSettings", () => {
  it("finds nothing for an empty or blank query", () => {
    expect(ids("")).toEqual([]);
    expect(ids("   ")).toEqual([]);
  });

  it("ignores case and extra spaces", () => {
    expect(ids("  AGENT   Runs At once ")[0]).toBe("sail.limits.max-concurrent");
  });

  it("puts a title match before a keyword match, and that before a description match", () => {
    // The Backups page starts with it, as some rows do, and comes first of those.
    const found = ids("backup");
    expect(found[0]).toBe("board.data.backup");
    // Both have it as a keyword only, so they keep the page's order.
    expect(found.indexOf("board.data.backup-github")).toBeGreaterThan(0);
    expect(found.indexOf("board.data.backup-github")).toBeLessThan(found.indexOf("board.data.backup-restore"));
    // "git" is in no title of the project's rows, but is a keyword of its repository.
    expect(ids("git")).toContain("project.general.repository");
  });

  it("ranks a title that starts with the word above one that only contains it", () => {
    const found = ids("agents");
    // "Agents at once" and "Where agents run".
    expect(found.indexOf("sail.limits.max-concurrent")).toBeGreaterThanOrEqual(0);
    expect(found.indexOf("sail.limits.max-concurrent")).toBeLessThan(found.indexOf("sail.limits.runner"));
  });

  it("finds a setting by an alternative name", () => {
    expect(ids("dark mode")).toContain("board.appearance.theme");
    expect(ids("parallel")).toContain("sail.limits.max-concurrent");
  });

  it("needs every word to match something", () => {
    expect(ids("where agents")).toContain("sail.limits.runner");
    expect(ids("where agents zzz")).toEqual([]);
    // Words may match different fields: the setting's title and where it lives.
    expect(ids("sail parallel")[0]).toBe("sail.limits.max-concurrent");
  });

  it("shows a section and its setting of the same name once, as the setting", () => {
    const found = searchSettings(settingsIndex(), "time zone").filter((entry) => entry.title === "Time zone");
    expect(found.map((entry) => entry.id)).toEqual(["board.time-zone.zone"]);
  });

  it("finds an automation's model by the automation, and says whose it is", () => {
    const [first] = searchSettings(settingsIndex(), "fix prs model");
    expect(first).toMatchObject({ id: "agents.operations.prFix", title: "Model" });
    expect(settingsLocation(first!)).toBe("Sail › Automations › Fix PRs");
  });

  it("finds Dream by its name and by the one it had, Improve automations", () => {
    for (const query of ["dream", "improve", "improve automations"]) {
      expect(ids(query)).toContain("sail.automations.improve_automations");
    }
    expect(ids("dream")[0]).toBe("sail.automations.improve_automations");
    expect(ids("dream model")).toContain("agents.operations.improve");
    expect(ids("improve model")).toContain("agents.operations.improve");
  });

  it("finds generated rows: notification kinds and model tiers", () => {
    expect(ids("checks failing")).toContain("board.notifications.group-pull_requests");
    expect(ids("deep")).toContain("agents.models.tiers.deep");
  });

  it("returns a sub-section after a row of the same rank", () => {
    // Both "Review skill" (a row) and the sub-section "Planning and review" match; the exact title wins first.
    expect(ids("planning and review")[0]).toBe("tasks.review");
    const found = ids("review skill");
    expect(found.indexOf("tasks.review.skill")).toBeLessThan(found.indexOf("tasks.review"));
  });

  it("puts a page above the rows and sections of the same rank", () => {
    expect(ids("general")[0]).toBe("general");
    expect(ids("skill")[0]).toBe("agents.skills");
  });

  it("caps the results", () => {
    expect(searchSettings(entries, "a", 5)).toHaveLength(5);
  });
});

const keyEvent = (
  key: string,
  mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {},
) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("isSearchShortcut", () => {
  it("takes / and Ctrl/Cmd+F", () => {
    expect(isSearchShortcut(keyEvent("/"))).toBe(true);
    expect(isSearchShortcut(keyEvent("f", { ctrlKey: true }))).toBe(true);
    expect(isSearchShortcut(keyEvent("F", { metaKey: true }))).toBe(true);
  });

  it("leaves other keys and combinations alone", () => {
    expect(isSearchShortcut(keyEvent("f"))).toBe(false);
    expect(isSearchShortcut(keyEvent("/", { ctrlKey: true }))).toBe(false);
    expect(isSearchShortcut(keyEvent("f", { ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isSearchShortcut(keyEvent("f", { ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSearchShortcut(keyEvent("k", { ctrlKey: true }))).toBe(false);
  });
});

describe("moveResult", () => {
  it("steps and wraps", () => {
    expect(moveResult(0, 1, 3)).toBe(1);
    expect(moveResult(2, 1, 3)).toBe(0);
    expect(moveResult(0, -1, 3)).toBe(2);
  });

  it("starts from either end when nothing is highlighted", () => {
    expect(moveResult(-1, 1, 3)).toBe(0);
    expect(moveResult(-1, -1, 3)).toBe(2);
  });

  it("has nothing to move to without results", () => {
    expect(moveResult(0, 1, 0)).toBe(-1);
  });
});

describe("looksLikeQuestion", () => {
  it("takes a question mark or a question word with a few more words", () => {
    expect(looksLikeQuestion("time limit?")).toBe(true);
    expect(looksLikeQuestion("How do I enable Copilot")).toBe(true);
    expect(looksLikeQuestion("where can I stop sail at night")).toBe(true);
  });

  it("leaves search words alone, even ones that start like a question", () => {
    expect(looksLikeQuestion("time limit")).toBe(false);
    expect(looksLikeQuestion("how")).toBe(false);
    expect(looksLikeQuestion("do not disturb")).toBe(false);
    expect(looksLikeQuestion("whenever")).toBe(false);
    expect(looksLikeQuestion("")).toBe(false);
  });
});

describe("initialActive", () => {
  it("starts on the best result for search words, and on the Ask row for a question or no result", () => {
    expect(initialActive("backup", 5)).toBe(1);
    expect(initialActive("how do I back up the board", 5)).toBe(0);
    expect(initialActive("zzzz", 0)).toBe(0);
  });
});

describe("activeOption", () => {
  const [a, b, c] = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("moves from the Ask row to a setting that is found later, unless the Ask row was picked", () => {
    expect(activeOption("worktrees", [], null)).toBe(0);
    expect(activeOption("worktrees", [a], null)).toBe(1);
    expect(activeOption("worktrees", [a], optionAt([], 0))).toBe(0);
    expect(activeOption("how do I add a worktree", [a], null)).toBe(0);
  });

  it("stays on the picked result as others come and go, and starts again when it goes", () => {
    const picked = optionAt([a, b], 2);
    expect(activeOption("x", [a, c, b], picked)).toBe(3);
    expect(activeOption("x", [b], picked)).toBe(1);
    expect(activeOption("x", [a, c], picked)).toBe(1);
    expect(activeOption("x", [], picked)).toBe(0);
  });
});

describe("askEntries", () => {
  it("sends every entry with its location, so the model can name any id", () => {
    const sent = askEntries(entries);
    expect(sent).toHaveLength(entries.length);
    const atOnce = sent.find((entry) => entry.id === "sail.limits.max-concurrent");
    expect(atOnce).toMatchObject({ title: "Agents at once", location: "Sail › Agent controls" });
    expect(atOnce?.keywords).toContain("parallel");
  });
});
