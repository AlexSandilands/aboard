import { existsSync, readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { SAIL_IMPROVE_TITLE } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  AUTOMATION_ENTRIES,
  DYNAMIC_ROW_PREFIXES,
  entryAt,
  settingsIndex,
  settingsLocation,
} from "./settingsIndex.logic";
import {
  parseSettingsTarget,
  redirectSettingsTarget,
  sectionOf,
  SETTINGS_PAGES,
  settingsPaletteEntries,
} from "./settingsNav.logic";

// With forward slashes on Windows too, which Node reads there, so that paths can be joined and matched as written here.
const SRC = fileURLToPath(new URL("../../..", import.meta.url)).replaceAll("\\", "/");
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
// id={`board.notifications.group-${id}`}. Only the words a setting's id starts with count.
const SECTIONS = SETTINGS_PAGES.flatMap((page) => page.sections);
const FIRST_WORDS = [...new Set(SECTIONS.map((section) => section.id.split(".")[0]!))].join("|");
const ID_ATTRIBUTE = new RegExp(
  `\\bid=(?:"((?:${FIRST_WORDS})\\.[^"]+)"|\\{\`((?:${FIRST_WORDS})\\.[^\`]+)\`\\})`,
  "g",
);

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
    // A page with no section of its name has an entry of its own, which is under no section.
    const misplaced = entries.filter((entry) => entry.id !== entry.page && sectionOf(entry.id)?.id !== entry.sectionId);
    expect(misplaced.map((entry) => entry.id)).toEqual([]);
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
    // Dream's name is one constant that both sides read.
    const said = (title: string) => (title === SAIL_IMPROVE_TITLE ? "title: SAIL_IMPROVE_TITLE" : `title: "${title}"`);
    const missing = AUTOMATION_ENTRIES.filter(({ title }) => !server.includes(said(title)));
    expect(missing.map(({ title }) => title)).toEqual([]);
  });
});

// Every string in the web app's code that names a settings target (`"agents.providers.t3-code"`, or
// `\`agents.providers.${harness}.cli-path\``), whatever passes it on: a SettingsLink, openSettings, a picker's
// settingsTarget, OverriddenInProjects, the redirects in settingsNav.logic.ts. Labels and keys that only happen to
// start with a group's name don't contain a dot after it.
const TARGET_LITERAL = new RegExp(`["\`]((?:${FIRST_WORDS})\\.[a-z0-9][a-zA-Z0-9._-]*(?:\\$\\{)?)`, "g");

function targetLiterals() {
  const found = new Map<string, string>();
  for (const file of [...sourceFiles(SRC, ".ts"), ...sourceFiles(SRC, ".tsx")]) {
    // The index itself, the board's event names (`project.upserted`) and the stats series (`sail.retries`).
    if (file.endsWith("settingsIndex.logic.ts") || /\/(state|components\/stats)\//.test(file)) continue;
    for (const match of readFileSync(file, "utf8").matchAll(TARGET_LITERAL)) {
      // `agents.models.*` in the table of what moved is everything under agents.models.
      const target = match[1]!.replace(/\.$/, "");
      if (!found.has(target)) found.set(target, file.slice(SRC.length));
    }
  }
  return found;
}

describe("settings links", () => {
  const { fixed, templated } = renderedIds();
  const sections = new Set(SECTIONS.map((section) => section.id));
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

/** The component names a source renders, with the hooks it calls (one can bring what it renders), and the files its imports bring them from. */
function rendered(source: string, file: string) {
  const imports = new Map<string, string>();
  for (const [, names, from] of source.matchAll(/import (?:type )?\{([^}]+)\} from "([^"]+)"/g)) {
    if (!/^(~|\.)/.test(from!)) continue;
    const path = from!.startsWith("~/") ? posix.join(SRC, from!.slice(2)) : posix.join(posix.dirname(file), from!);
    for (const name of names!.split(",")) imports.set(name.trim(), path.replace(/(\.tsx)?$/, ".tsx"));
  }
  return {
    imports,
    tags: new Set([...source.matchAll(/<([A-Z]\w+)|\b(use[A-Z]\w+)\(/g)].map((match) => (match[1] ?? match[2])!)),
  };
}

/** The setting ids each page renders, following its components from the page's `case` in SettingsPage.tsx down. */
function idsByPage(): Map<string, string[]> {
  const pagesFile = posix.join(SRC, "components/settings/pages/SettingsPage.tsx");
  const source = readFileSync(pagesFile, "utf8");
  const { imports } = rendered(source, pagesFile);
  const idsIn = (text: string) =>
    [...text.matchAll(ID_ATTRIBUTE)].map((match) => match[1] ?? `${match[2]!.split("${")[0]!}*`);
  const body = (name: string) => {
    const start = source.search(new RegExp(`(?:function|const) ${name}\\b`));
    return start < 0 ? "" : source.slice(start, source.indexOf("\n}", start));
  };
  const pages = new Map<string, string[]>();
  const blocks = source.split(/\n    case /).slice(1);
  for (const block of [...blocks, `"projects": <ProjectSettingsPage />`, `"cortex": <CortexPage />`]) {
    const page = /^"([^"]+)"/.exec(block)![1]!;
    const text = block.split("\n  }\n}")[0]!;
    const ids = idsIn(text);
    const seen = new Set<string>();
    const queue: string[] = [];
    // A component defined in SettingsPage.tsx itself is read there, and only its own part of the file.
    const visit = (from: string, tags: Iterable<string>, known: Map<string, string>) => {
      for (const tag of tags) {
        const file = known.get(tag);
        if (file) queue.push(file);
        else if (from === pagesFile && tag !== "WithSettings") visit("", rendered(body(tag), pagesFile).tags, imports);
      }
    };
    visit(pagesFile, rendered(text, pagesFile).tags, imports);
    for (let file = queue.pop(); file; file = queue.pop()) {
      // A link to Settings, or the page's frame, shows no setting of its own.
      if (seen.has(file) || !existsSync(file) || file.includes("/settings/shell/")) continue;
      seen.add(file);
      const content = readFileSync(file, "utf8");
      ids.push(...idsIn(content));
      const inside = rendered(content, file);
      visit(file, inside.tags, inside.imports);
    }
    pages.set(page, ids);
  }
  return pages;
}

describe("the page an entry opens", () => {
  const pages = idsByPage();
  const shows = (page: string, id: string) =>
    pages.get(page)!.some((shown) => (shown.endsWith("*") ? id.startsWith(shown.slice(0, -1)) : shown === id));

  it("reads every page's contents", () => {
    expect([...pages.keys()].sort()).toEqual(SETTINGS_PAGES.map((page) => page.id).sort());
    expect([...pages].filter(([, ids]) => ids.length === 0)).toEqual([]);
  });

  it("is the page that shows it, for every entry in search and Ask", () => {
    const wrong = entries
      .filter((entry) => entry.id !== entry.page)
      .filter((entry) => parseSettingsTarget(entry.id)?.page !== entry.page || !shows(entry.page, entry.id))
      // Keybindings makes a section per group of the registry, whose ids it takes from there.
      .filter((entry) => !(entry.kind === "section" && entry.page === "keybindings"));
    expect(wrong.map((entry) => `${entry.id} (${entry.page})`)).toEqual([]);
  });

  it("tells the pages apart: a setting isn't found on the page it left", () => {
    // A guard on the scan. It goes by file, so a page also "shows" what else is in a file it uses a component of.
    for (const [page, id] of [
      ["general", "board.appearance.theme"],
      ["backups", "board.data.trash-retention"],
      ["tasks", "tasks.new-tasks.import-enabled"],
      ["cortex", "server.devices.list"],
      ["agent-controls", "sail.automations.pause-sail"],
    ] as const) {
      expect(shows(page, id)).toBe(false);
    }
  });

  it("is a page for every palette entry", () => {
    const wrong = settingsPaletteEntries().filter((entry) => parseSettingsTarget(entry.target)?.page !== entry.page);
    expect(wrong).toEqual([]);
  });
});

describe("entryAt", () => {
  it("opens an indexed id as its own entry", () => {
    expect(entryAt(entries, "sail.limits.timeout")?.title).toBe(
      entries.find((entry) => entry.id === "sail.limits.timeout")!.title,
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
  it("names the heading and the page a setting is on", () => {
    const row = entries.find((entry) => entry.id === "sail.limits.timeout")!;
    expect(settingsLocation(row)).toBe("Sail › Agent controls");
    const tiers = entries.find((entry) => entry.id === "agents.models.tiers.list")!;
    expect(settingsLocation(tiers)).toBe("Agents › Models");
  });

  it("gives a page just its heading, whether the entry is the page's or its one section's", () => {
    const location = (id: string) => settingsLocation(entries.find((entry) => entry.id === id)!);
    expect(location("tasks")).toBe("Workflow");
    expect(location("board.appearance")).toBe("App");
    expect(location("tasks.review")).toBe("Workflow › Tasks");
    // A section of another page that shares a page's name.
    expect(location("keybindings.general")).toBe("App › Keybindings");
  });
});
