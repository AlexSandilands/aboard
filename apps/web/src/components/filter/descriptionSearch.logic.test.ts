import { searchWords } from "@repo/contracts";
import { expect, it } from "vitest";
import { descriptionSearch, fromMatch, searchedInDescriptions } from "./descriptionSearch.logic";

it("asks the same for the same words, and nothing for a letter", () => {
  const ask = (text: string) => searchedInDescriptions(searchWords(text));
  expect(ask('Rate  "One page"')).toBe('"one page" "rate"');
  expect(ask('"one page" rate')).toBe(ask('rate "one page"'));
  expect(ask('page "status:done"')).toBe('"page" "status:done"');
  for (const text of ["rate limit", 'page "status:done"', '"-label:bug" owner:alex', '"one page" #41'])
    expect(searchWords(ask(text)).sort()).toEqual(searchWords(text).sort());
  expect(ask("a")).toBe("");
  expect(ask("")).toBe("");
});

it("says nothing is found only once the server has answered for these words", () => {
  const hits = new Map([["a", "the rate"]]);
  const none = new Map<string, string>();
  expect(descriptionSearch("", "", undefined, true)).toEqual({ found: undefined, looking: false });
  // Still typing: the answer there is was for other words.
  expect(descriptionSearch("rate", "ra", none, false)).toEqual({ found: undefined, looking: true });
  expect(descriptionSearch("rate", "rate", undefined, true)).toEqual({ found: undefined, looking: true });
  expect(descriptionSearch("rate", "rate", hits, false)).toEqual({ found: hits, looking: false });
  // Offline it has failed, and there is nothing to wait for.
  expect(descriptionSearch("rate", "rate", undefined, false)).toEqual({ found: undefined, looking: false });
});

it("starts a short line just before what was found", () => {
  const excerpt = "…the whole page on every quantity change, which is slow";
  expect(fromMatch(excerpt, ["quantity"])).toBe("…on every quantity change, which is slow");
  expect(fromMatch(excerpt, ["whole", "slow"])).toBe(excerpt);
  expect(fromMatch(excerpt, ["elsewhere"])).toBe(excerpt);
  expect(fromMatch("https://example.com/a/long/address", ["address"])).toBe("…address");
});
