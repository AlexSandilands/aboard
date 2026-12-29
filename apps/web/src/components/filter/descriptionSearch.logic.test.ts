import { searchWords } from "@repo/contracts";
import { expect, it } from "vitest";
import { fromMatch, searchedInDescriptions } from "./descriptionSearch.logic";

it("asks the same for the same words, and nothing for a letter", () => {
  const ask = (text: string) => searchedInDescriptions(searchWords(text));
  expect(ask('Rate  "One page" status:reviw')).toBe('"one page" "rate"');
  expect(ask('"one page" rate')).toBe(ask('rate "one page" label:x'));
  expect(ask('page "status:done"')).toBe('"page" "status:done"');
  for (const text of ["rate limit", 'page "status:done"', '"-label:bug" owner:alex', '"one page" #41'])
    expect(searchWords(ask(text)).sort()).toEqual(searchWords(text).sort());
  expect(ask("a")).toBe("");
  expect(ask("")).toBe("");
});

it("starts a short line just before what was found", () => {
  const excerpt = "…the whole page on every quantity change, which is slow";
  expect(fromMatch(excerpt, ["quantity"])).toBe("…on every quantity change, which is slow");
  expect(fromMatch(excerpt, ["whole", "slow"])).toBe(excerpt);
  expect(fromMatch(excerpt, ["elsewhere"])).toBe(excerpt);
  expect(fromMatch("https://example.com/a/long/address", ["address"])).toBe("…address");
});
