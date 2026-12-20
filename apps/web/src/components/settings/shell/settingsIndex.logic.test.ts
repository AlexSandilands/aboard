import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AUTOMATION_ENTRIES,
  DYNAMIC_ROW_PREFIXES,
  entryAt,
  settingsIndex,
  settingsLocation,
} from "./settingsIndex.logic";
import { redirectSettingsTarget, SETTINGS_GROUP_IDS, SETTINGS_GROUPS } from "./settingsNav.logic";

const SRC = fileURLToPath(new URL("../../..", import.meta.url));
const SERVER_AUTOMATIONS = fileURLToPath(new URL("../../../../../server/src/sail/automations", import.meta.url));

function sourceFiles(dir: string, suffix: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sourceFiles(path, suffix, out);
    else if (entry.name.endsWith(suffix) && !entry.name.endsWith(`.test${suffix}`)) out.push(path);
  }
  return out;
}

// The element ids the settings components give to sub-sections, cards and rows: `id="board.data.backup"` or
// id={`board.notifications.kind-${kind}`}. Only the settings groups' prefixes count.
const GROUPS = SETTINGS_GROUP_IDS.join("|");
const ID_ATTRIBUTE = new RegExp(`\\bid=(?:"((?:${GROUPS})\\.[^"]+)"|\\{\`((?:${GROUPS})\\.[^\`]+)\`\\})`, "g");

function renderedIds() {
  const fixed = new Set<string>();
  const templated = new Set<string>();
  for (const file of sourceFiles(SRC, ".tsx")) {
    for (const match of readFileSync(file, "utf8").matchAll(ID_ATTRIBUTE)) {
      if (match[1]) fixed.add(match[1]);
      // The part before the first `${` is what the rest is built on.
      else if (match[2]) templated.add(match[2].split("${")[0]!);
    }
  }
  return { fixed, templated };
}

const entries = settingsIndex();
const indexed = new Set(entries.map((entry) => entry.id));

describe("settingsIndex", () => {
  const { fixed, templated } = renderedIds();

  it("finds the ids the components render", () => {
    // A guard on the scan itself: a changed attribute style would otherwise pass the checks below by finding nothing.
    expect(fixed.size).toBeGreaterThan(60);
    expect(templated.size).toBeGreaterThan(2);
  });

  it("has an entry for every sub-section, card and row the components render", () => {
    // `<group>.<section>.settings` and `.status` are the card a sub-section's rows sit in, named like the sub-section
    // itself, which its own entry already finds.
    const missing = [...fixed].filter((id) => !indexed.has(id) && !/\.(settings|status)$/.test(id));
    expect(missing).toEqual([]);
  });

  it("has entries for rows built from a template, or lists their prefix as dynamic", () => {
    const missing = [...templated].filter(
      (prefix) => !DYNAMIC_ROW_PREFIXES.includes(prefix) && ![...indexed].some((id) => id.startsWith(prefix)),
    );
    expect(missing).toEqual([]);
  });

  it("has no entry for a row that is not rendered", () => {
    const stale = entries
      .filter((entry) => entry.kind !== "section")
      .filter((entry) => !fixed.has(entry.id) && ![...templated].some((prefix) => entry.id.startsWith(prefix)))
      .map((entry) => entry.id);
    expect(stale).toEqual([]);
  });

  it("gives every entry a unique id, a title and a place in the sidebar", () => {
    expect(indexed.size).toBe(entries.length);
    expect(entries.filter((entry) => entry.title.trim() === "").map((entry) => entry.id)).toEqual([]);
    expect(entries.filter((entry) => !entry.id.startsWith(entry.sectionId)).map((entry) => entry.id)).toEqual([]);
  });

  it("indexes the built-in automations as rows of the Automations list, with nothing folded", () => {
    expect(entries.filter((entry) => entry.foldedIn !== null)).toEqual([]);
    for (const { key } of AUTOMATION_ENTRIES) {
      expect(entries.find((entry) => entry.id === `sail.automations.${key}`)).toMatchObject({
        sectionId: "sail.automations",
      });
    }
  });

  it("names the built-in automations as the server does", () => {
    const server = sourceFiles(SERVER_AUTOMATIONS, ".ts")
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const missing = AUTOMATION_ENTRIES.filter(({ title }) => !server.includes(`title: "${title}"`));
    expect(missing.map(({ title }) => title)).toEqual([]);
  });
});

// Every string in the web app's code that names a settings target (`"agents.providers.t3-code"`, or
// `\`agents.providers.${harness}.cli-path\``), whatever passes it on: a SettingsLink, openSettings, a picker's
// settingsTarget, OverriddenInProjects, the redirects in settingsNav.logic.ts. Labels and keys that only happen to
// start with a group's name don't contain a dot after it.
const TARGET_LITERAL = new RegExp(`["\`]((?:${GROUPS})\\.[a-z0-9][a-z0-9._-]*(?:\\$\\{)?)`, "g");

function targetLiterals() {
  const found = new Map<string, string>();
  for (const file of [...sourceFiles(SRC, ".ts"), ...sourceFiles(SRC, ".tsx")]) {
    // The index itself, and the board's event names (`project.upserted`).
    if (file.endsWith("settingsIndex.logic.ts") || file.includes("/state/")) continue;
    for (const match of readFileSync(file, "utf8").matchAll(TARGET_LITERAL)) {
      if (!found.has(match[1]!)) found.set(match[1]!, file.slice(SRC.length));
    }
  }
  return found;
}

describe("settings links", () => {
  const { fixed, templated } = renderedIds();
  const sections = new Set(SETTINGS_GROUPS.flatMap((group) => group.sections.map((section) => section.id)));
  const prefixes = [...DYNAMIC_ROW_PREFIXES, ...templated];
  const resolves = (target: string) => {
    if (target.endsWith("${")) {
      const prefix = target.slice(0, -2);
      return [...indexed, ...fixed, ...prefixes].some((id) => id.startsWith(prefix) || prefix.startsWith(id));
    }
    const moved = redirectSettingsTarget(target);
    // A redirect's prefix (`agents.models.tiers`, which every row under it moves by) counts when rows are under it.
    const under = (id: string) => id.startsWith(`${moved}.`);
    return (
      sections.has(moved) ||
      indexed.has(moved) ||
      fixed.has(moved) ||
      prefixes.some((prefix) => moved.startsWith(prefix)) ||
      [...indexed].some(under)
    );
  };

  it("finds the targets the code links to", () => {
    expect(targetLiterals().size).toBeGreaterThan(40);
    // The scan covers the whole web app, not only the components: the router links to settings too.
    expect(sourceFiles(SRC, ".tsx").map((file) => file.slice(SRC.length).replace(/^\//, ""))).toContain("router.tsx");
  });

  it("links only to settings that are there, once an old target is read as where it moved", () => {
    const dead = [...targetLiterals()].filter(([target]) => !resolves(target)).map(([t, file]) => `${t} (${file})`);
    expect(dead).toEqual([]);
  });
});

describe("entryAt", () => {
  it("opens an indexed id as its own entry", () => {
    expect(entryAt(entries, "sail.limits.quiet-hours")?.title).toBe(
      entries.find((entry) => entry.id === "sail.limits.quiet-hours")!.title,
    );
  });

  it("opens a row on a machine's card through the section it is in, at the row", () => {
    const id = "agents.providers.machine-devbox.claude-code.cli-path";
    expect(entryAt(entries, id)).toMatchObject({ id, kind: "row", sectionId: "agents.providers" });
  });

  it("finds nothing for an id outside every entry, or none", () => {
    expect(entryAt(entries, "nowhere.at-all")).toBeUndefined();
    expect(entryAt(entries, undefined)).toBeUndefined();
  });
});

describe("settingsLocation", () => {
  it("names the group and sub-section a setting is in", () => {
    const row = entries.find((entry) => entry.id === "sail.limits.quiet-hours")!;
    expect(settingsLocation(row)).toBe("Sail › Limits & safety");
    const tiers = entries.find((entry) => entry.id === "agents.models.tiers.list")!;
    expect(settingsLocation(tiers)).toBe("Agents › Models");
  });

  it("gives a sub-section just its group", () => {
    const section = entries.find((entry) => entry.id === "tasks.review")!;
    expect(settingsLocation(section)).toBe("Tasks");
  });
});
