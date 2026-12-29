import { describe, expect, it } from "vitest";
import {
  asWords,
  cardSays,
  closeQuote,
  excerptAround,
  readableDescription,
  readFilterToken,
  searchTokens,
  searchWords,
} from "./taskSearch.ts";

describe("searchTokens", () => {
  it("cuts text into words, phrases and typed filters", () => {
    expect(searchTokens('rate "one page" label:bug,ui -status:done project:"Web shop" #12')).toEqual([
      "rate",
      '"one page"',
      "label:bug,ui",
      "-status:done",
      'project:"Web shop"',
      "#12",
    ]);
  });

  it("takes a quote that isn't closed yet to the end", () => {
    expect(searchTokens('fix "one pa')).toEqual(["fix", '"one pa']);
    expect(searchTokens("  ")).toEqual([]);
  });
});

describe("closeQuote", () => {
  it("closes a phrase or a value that is still open, and leaves the rest", () => {
    expect(closeQuote('fix "one pa')).toBe('fix "one pa"');
    expect(closeQuote('label:"nope')).toBe('label:"nope"');
    expect(closeQuote('5" "rate')).toBe('5" "rate"');
    for (const text of ["", "rate", '"one page"', 'label:"nope"', '"one" 5"']) expect(closeQuote(text)).toBe(text);
  });
});

describe("readFilterToken", () => {
  it("reads the key, the value and a minus", () => {
    expect(readFilterToken("label:bug")).toEqual({ key: "label", value: "bug", not: false });
    expect(readFilterToken("-Status:done")).toEqual({ key: "status", value: "done", not: true });
    expect(readFilterToken("label:")).toEqual({ key: "label", value: "", not: false });
    expect(readFilterToken("label:area:web")).toEqual({ key: "label", value: "area:web", not: false });
  });

  it("leaves words and keys there is no filter for", () => {
    for (const token of ["bug", "owner:alex", "https://example.com/a", "12:30", "-"])
      expect(readFilterToken(token)).toBeNull();
  });
});

describe("searchWords", () => {
  it("has the words and phrases in lower case", () => {
    expect(searchWords('Rate LIMIT "One page" owner:alex')).toEqual(["rate", "limit", "one page", "owner:alex"]);
    expect(searchWords('""')).toEqual([]);
  });

  it("looks for what is written like a filter, as searches from before there were any do", () => {
    expect(searchWords("label:bug -status:done")).toEqual(["label:bug", "-status:done"]);
    expect(searchWords('project:"Web shop"')).toEqual(["project:web shop"]);
  });
});

describe("asWords", () => {
  it("puts what is written like a filter in quotes, and leaves the rest", () => {
    expect(asWords("fix  label:bug -status:done")).toBe('fix  "label:bug" "-status:done"');
    expect(asWords('project:"Web shop" label:')).toBe('"project:Web shop" "label:"');
    for (const text of ["", "rate owner:alex", '"label:bug" "one pa']) expect(asWords(text)).toBe(text);
  });

  it("changes nothing the second time, nor what is looked for", () => {
    const text = 'label:bug project:"Web shop" rate';
    expect(asWords(asWords(text))).toBe(asWords(text));
    expect(searchWords(asWords(text))).toEqual(searchWords(text));
  });
});

describe("cardSays", () => {
  const task = (number: number, numberPrefix?: string) => ({
    title: "Rate limit",
    number,
    labels: ["api"],
    links: [],
    ...(numberPrefix ? { numberPrefix } : {}),
  });

  it("finds a number by its start, with or without the hash", () => {
    for (const word of ["#42", "42", "4", "#4"]) expect(cardSays(task(42), word)).toBe(true);
    for (const word of ["#43", "2", "#", "e42"]) expect(cardSays(task(42), word)).toBe(false);
  });

  it("finds a machine's number with its prefix, and by the number alone", () => {
    for (const word of ["#e7", "e7", "7", "#7"]) expect(cardSays(task(7, "E"), word)).toBe(true);
    expect(cardSays(task(71, "E"), "e7")).toBe(true);
    expect(cardSays(task(7, "E2"), "#e27")).toBe(true);
    for (const word of ["#f7", "e8", "#e"]) expect(cardSays(task(7, "E"), word)).toBe(false);
    expect(searchWords("#E7 rate").every((word) => cardSays(task(7, "E"), word))).toBe(true);
  });
});

describe("descriptions", () => {
  it("reads as one line without images and marks", () => {
    expect(readableDescription("## Why\n\n- It is **slow**\n![image](attachment:1)\n> and `old`")).toBe(
      "Why It is slow and old",
    );
  });

  it("shows the text around the word", () => {
    const text = `${"lorem ipsum ".repeat(10)}the Limit is hit ${"dolor sit ".repeat(20)}`.trim();
    const excerpt = excerptAround(text, "limit");
    expect(excerpt).toMatch(/^….*the Limit is hit.*…$/);
    expect(excerpt.length).toBeLessThanOrEqual(122);
    expect(excerptAround("The limit", "limit")).toBe("The limit");
    expect(excerptAround(`${"x".repeat(60)}limit`, "limit")).toBe("…limit");
  });
});
