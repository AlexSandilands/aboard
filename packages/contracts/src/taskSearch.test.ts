import { describe, expect, it } from "vitest";
import {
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
  it("has the words and phrases in lower case, without the typed filters", () => {
    expect(searchWords('Rate LIMIT "One page" label:bug status:reviw owner:alex')).toEqual([
      "rate",
      "limit",
      "one page",
      "owner:alex",
    ]);
    expect(searchWords('""')).toEqual([]);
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
