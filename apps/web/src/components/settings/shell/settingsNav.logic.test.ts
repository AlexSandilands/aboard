import { expect, it } from "vitest";
import { SETTINGS_PAGES } from "./settingsNav.logic";

// That the ids exist and every page has a section is held by the types; that no two pages share one isn't.
it("gives every section a unique id, and every row one place", () => {
  const ids = SETTINGS_PAGES.flatMap((page) => page.sections.flatMap((s) => [s.id, ...s.rows]));
  expect(new Set(ids).size).toBe(ids.length);
});
