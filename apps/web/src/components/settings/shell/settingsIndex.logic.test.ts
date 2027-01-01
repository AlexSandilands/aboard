import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DYNAMIC_ROW_PREFIXES, settingsIndex } from "./settingsIndex.logic";
import { redirectSettingsTarget, SETTINGS_PAGES } from "./settingsNav.logic";

// With forward slashes on Windows too, which Node reads there, so that paths can be joined and matched as written here.
const SRC = fileURLToPath(new URL("../../..", import.meta.url)).replaceAll("\\", "/");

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

  it("has an entry for every sub-section, card and row the components render", () => {
    // `<group>.<section>.settings` and `.status` are the card a sub-section's rows sit in, named like the sub-section
    // itself, which its own entry already finds.
    const missing = [...fixed].filter((id) => !indexed.has(id) && !/\.(settings|status)$/.test(id));
    expect(missing).toEqual([]);
  });

  it("has no entry for a row that is not rendered", () => {
    const stale = entries
      .filter((entry) => entry.kind !== "section")
      .filter((entry) => !fixed.has(entry.id) && ![...templated].some((prefix) => entry.id.startsWith(prefix)))
      .map((entry) => entry.id);
    expect(stale).toEqual([]);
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

  it("links only to settings that are there, once an old target is read as where it moved", () => {
    const dead = [...targetLiterals()].filter(([target]) => !resolves(target)).map(([t, file]) => `${t} (${file})`);
    expect(dead).toEqual([]);
  });
});
