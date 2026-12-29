import { searchWords } from "@repo/contracts";
import { expect, it } from "vitest";
import { searchedInDescriptions } from "./descriptionSearch.logic";

it("asks the same for the same words, and nothing for a letter", () => {
  const ask = (text: string) => searchedInDescriptions(searchWords(text));
  expect(ask('Rate  "One page" status:reviw')).toBe('"one page" rate');
  expect(ask('"one page" rate')).toBe(ask('rate "one page" label:x'));
  expect(ask("a")).toBe("");
  expect(ask("")).toBe("");
});
