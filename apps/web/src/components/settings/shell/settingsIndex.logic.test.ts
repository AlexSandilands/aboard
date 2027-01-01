import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { settingsIndex } from "./settingsIndex.logic";

// With forward slashes on Windows too, which Node reads there.
const SRC = fileURLToPath(new URL("../../..", import.meta.url)).replaceAll("\\", "/");

/** The ids the components give their rows and cards: whole ones, and what the built ones start with. */
function renderedIds() {
  const fixed = new Set<string>();
  const starts: string[] = [];
  for (const path of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!path.endsWith(".tsx")) continue;
    for (const match of readFileSync(`${SRC}/${path}`, "utf8").matchAll(/\bid=\{?(?:"([^"]+)"|`([^`$]+)\$\{)/g)) {
      if (match[1]) fixed.add(match[1]);
      else starts.push(match[2]!);
    }
  }
  return { fixed, starts };
}

// The types hold the other way round: a row or a link can only name an id the index has.
it("has no entry for a row that is not rendered", () => {
  const { fixed, starts } = renderedIds();
  const stale = settingsIndex()
    .filter((entry) => entry.kind !== "section")
    .filter((entry) => !fixed.has(entry.id) && !starts.some((start) => entry.id.startsWith(start)))
    .map((entry) => entry.id);
  expect(stale).toEqual([]);
});
