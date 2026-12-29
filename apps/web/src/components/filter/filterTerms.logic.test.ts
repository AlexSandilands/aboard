import { describe, expect, it } from "vitest";
import { filterParams, readFilters } from "~/components/board/boardFilters.logic";
import {
  addTerm,
  filterCount,
  filtersOf,
  filterTerms,
  inOrderSeen,
  lastWord,
  mistakeFix,
  mistakesText,
  nearest,
  projectSlugs,
  readMistakes,
  readToken,
  takeTerms,
  termText,
  toggleValue,
  valueName,
  valueState,
  waysOut,
  withKey,
  wordsWhileTyping,
  type FilterNames,
  type FilterTerm,
} from "./filterTerms.logic";

const names: FilterNames = {
  labels: ["bug", "docs", "ui"],
  epics: [
    { id: "e41", number: 41, title: "One-page checkout" },
    { id: "e7", number: 7, numberPrefix: "E", title: "Offline" },
  ],
  projects: [
    { id: "p1", title: "Web shop" },
    { id: "p2", title: "Web-shop!" },
    { id: "p3", title: "Größe" },
  ],
};

/** What typing `text` and a space gives, as the field writes it back. */
const chips = (text: string) => takeTerms(`${text} `, names).terms.map((term) => termText(term, names));
const typed = (text: string): FilterTerm[] => takeTerms(`${text} `, names).terms;
const write = (terms: ReadonlyArray<FilterTerm>) => terms.map((term) => termText(term, names)).join(" ");

describe("typed filters", () => {
  it("reads them and writes them back the same", () => {
    const text =
      "label:bug,ui -label:docs status:in-progress is:blocked has:plan epic:#41 epic:#E7 tier:none sail:on updated:<7d due:overdue project:web-shop-2";
    expect(chips(text).join(" ")).toBe(text);
  });

  it("takes other ways to write a value", () => {
    expect(chips('Label:#Bug STATUS:In_Progress epic:41 epic:"One-page checkout" project:"web shop"')).toEqual([
      "label:bug",
      "status:in-progress",
      "epic:#41",
      "epic:#41",
      "project:web-shop",
    ]);
    expect(chips("label:bug,bug,")).toEqual(["label:bug"]);
  });

  it("keeps a mistake as it was typed, and doesn't apply any of it", () => {
    const { terms, mistakes, text } = takeTerms("rate status:reviw label:bug,nope limit ", names);
    expect(terms).toEqual([]);
    expect(mistakes.map(({ token, wrong }) => [token, wrong?.value])).toEqual([
      ["status:reviw", "reviw"],
      ["label:bug,nope", "nope"],
    ]);
    expect(text).toBe("rate limit ");
  });

  it("has no minus for what the board covers", () => {
    expect(readToken("-is:archived", names)).toHaveProperty("mistake.wrong", { value: "archived", why: "no-minus" });
    expect(readToken("-is:nope", names)).toHaveProperty("mistake.wrong", { value: "nope", why: "unknown" });
    expect(readToken("is:archived", names)).toHaveProperty("term");
  });

  it("doesn't choose for the user between two of what there can be one of", () => {
    expect(readToken("epic:#41,#E7", names)).toHaveProperty("mistake.wrong", { value: "#E7", why: "one-value" });
    expect(readToken("updated:<7d,<30d", names)).toHaveProperty("mistake.wrong.why", "one-value");
    expect(chips("epic:#41,41 -epic:#41,#E7")).toEqual(["epic:#41", "-epic:#41,#E7"]);
  });

  it("doesn't take the comma of a yes-or-no filter for an or", () => {
    expect(readToken("is:blocked,priority", names)).toHaveProperty("mistake.wrong", {
      value: "priority",
      why: "apart",
    });
    expect(readToken("has:pr,plan", names)).toHaveProperty("mistake.wrong.why", "apart");
    expect(chips("is:blocked,blocked -is:blocked,priority")).toEqual(["is:blocked", "-is:blocked -is:priority"]);
  });

  it("leaves the word being typed, and finishes it when the field closes", () => {
    expect(takeTerms("rate label:bug", names)).toEqual({ text: "rate label:bug", terms: [], mistakes: [] });
    expect(takeTerms("rate label:bug", names, true)).toMatchObject({ text: "rate", terms: [{ key: "label" }] });
    expect(takeTerms("rate label:", names, true)).toEqual({ text: "rate", terms: [], mistakes: [] });
    expect(takeTerms("rate -", names, true).text).toBe("rate");
    expect(takeTerms("label:bug ra", names)).toMatchObject({ text: "ra", terms: [{ key: "label" }] });
    expect(lastWord("rate label:b")).toBe("label:b");
    expect(lastWord("rate ")).toBe("");
    expect(lastWord('fix "one pa')).toBe('"one pa');
  });

  it("doesn't search for a filter that isn't finished", () => {
    expect(wordsWhileTyping("rate label:b")).toBe("rate");
    expect(wordsWhileTyping("rate -")).toBe("rate");
    expect(wordsWhileTyping('owner:alex "one page')).toBe('owner:alex "one page"');
  });

  it("reads the mistakes the URL holds", () => {
    const mistakes = readMistakes("status:reviw label:bug", names);
    expect(mistakes.map(({ token, wrong }) => [token, wrong?.value])).toEqual([
      ["status:reviw", "reviw"],
      ["label:bug", undefined],
    ]);
    expect(mistakesText(mistakes)).toBe("status:reviw label:bug");
  });

  it("closes a phrase or a value whose quote is still open", () => {
    expect(wordsWhileTyping('fix "rate lim')).toBe('fix "rate lim"');
    const { mistakes } = readFilters({ mistakes: 'status:reviw label:"nope' });
    expect(readMistakes(mistakes, names).map((mistake) => mistake.token)).toEqual(["status:reviw", 'label:"nope"']);
    expect(takeTerms('label:"nope', names, true).mistakes[0]!.token).toBe('label:"nope"');
  });

  it("keeps the words of an old search words, in the field too", () => {
    const { text, mistakes } = readFilters({ q: "label:bug login" });
    expect([text, mistakes]).toEqual(['"label:bug" login', ""]);
    expect(takeTerms(`${text} `, names)).toMatchObject({ terms: [], mistakes: [] });
    expect(wordsWhileTyping(text)).toBe(text);
  });
});

describe("terms", () => {
  it("are the board's filters, and nothing is lost on the way back", () => {
    const params = {
      epic: "e41",
      labels: "ui,bug",
      status: "planned,review",
      tier: "light,none",
      sail: "on,default",
      q: "login label:bug",
      mistakes: "status:reviw",
      not: "is:blocked,has:pr,status:done,label:docs",
      updated: "<7d",
      created: ">4w",
      due: "overdue",
      attention: true,
      approval: true,
      pr: true,
      blocked: true,
      priority: true,
      manual: true,
      plan: true,
      inprogress: true,
      archived: true,
    } as const;
    const filters = readFilters(params);
    const terms = filterTerms({ filters, projectIds: ["p1"] });
    const back = filtersOf(terms, filters);
    expect(back.projectIds).toEqual(["p1"]);
    expect(filterParams(back.filters)).toEqual(filterParams(filters));
  });

  it("joins what is about the same thing, and the newer one wins from its opposite", () => {
    let terms = typed("label:bug");
    terms = addTerm(terms, typed("label:ui")[0]!);
    expect(write(terms)).toBe("label:bug,ui");
    terms = addTerm(terms, typed("-label:bug")[0]!);
    expect(write(terms)).toBe("label:ui -label:bug");
    terms = addTerm(terms, typed("label:bug")[0]!);
    expect(write(terms)).toBe("label:ui,bug");
  });

  it("has one epic and one of each date, but can leave out more", () => {
    let terms = typed("updated:<30d");
    terms = addTerm(terms, typed("updated:<7d")[0]!);
    expect(write(terms)).toBe("updated:<7d");
    terms = addTerm(terms, typed("-updated:<24h")[0]!);
    expect(write(terms)).toBe("updated:<7d -updated:<24h");
  });

  it("keeps each yes-or-no filter apart", () => {
    let terms = addTerm(typed("is:blocked"), typed("is:priority")[0]!);
    expect(write(terms)).toBe("is:blocked is:priority");
    terms = toggleValue(terms, "is", "blocked");
    expect(write(terms)).toBe("is:priority");
  });

  it("ends the in-progress filter when a project is chosen", () => {
    expect(write(addTerm(typed("is:active"), typed("project:web-shop")[0]!))).toBe("project:web-shop");
  });

  it("toggles a value on, to left out, and off", () => {
    let terms = toggleValue([], "label", "bug");
    expect(valueState(terms, "label", "bug")).toBe("wanted");
    terms = toggleValue(terms, "label", "bug", true);
    expect(valueState(terms, "label", "bug")).toBe("excluded");
    expect(toggleValue(terms, "label", "bug", true)).toEqual([]);
  });

  it("stay in the order they came", () => {
    const terms = typed("status:done label:bug is:blocked");
    expect(write(inOrderSeen(terms, ["is:blocked", "label"]))).toBe("is:blocked label:bug status:done");
  });
});

describe("mistakeFix", () => {
  const fix = (token: string) => {
    const [mistake] = readMistakes(token, names);
    const term = mistakeFix(mistake!, names);
    return term && termText(term, names);
  };
  it("puts the nearest value in the place of the wrong one and keeps the others", () => {
    expect(fix("status:reviw")).toBe("status:review");
    expect(fix("-label:bug,dosc")).toBe("-label:bug,docs");
    expect(fix("project:web-shp")).toBe("project:web-shop");
    expect(fix("updated:7d")).toBe("updated:<7d");
  });

  it("is the filter itself once the board knows its values", () => {
    expect(readMistakes("label:bug", names)[0]!.wrong).toBeNull();
    expect(fix("label:bug")).toBe("label:bug");
  });

  it("has the last of two where there can be one", () => {
    expect(fix("epic:#41,#E7")).toBe("epic:#E7");
  });

  it("writes yes-or-no filters apart", () => {
    expect(fix("is:blocked,priorty")).toBe("is:blocked is:priority");
    const [mistake] = readMistakes("is:blocked,priority", names);
    expect(write(addTerm([], mistakeFix(mistake!, names)!))).toBe("is:blocked is:priority");
  });

  it("offers nothing when one of the values is near nothing, or can't be left out", () => {
    expect(fix("label:bug,nothing-like-it")).toBeNull();
    expect(fix("-is:active")).toBeNull();
    expect(fix("label:")).toBeNull();
  });
});

describe("filterCount", () => {
  it("counts the chips, with the words as one and without the project scope", () => {
    expect(filterCount(readFilters({}))).toBe(0);
    expect(filterCount(readFilters({ project: "p" }))).toBe(0);
    expect(filterCount(readFilters({ status: "review,done", labels: "a,b", attention: true, not: "label:c" }))).toBe(4);
    expect(filterCount(readFilters({ q: "rate limit", mistakes: "status:reviw" }))).toBe(2);
    expect(filterCount(readFilters({ q: "label:bug" }))).toBe(1);
  });
});

describe("withKey", () => {
  it("changes the key and nothing else", () => {
    expect(withKey("-lable:docs", "label")).toBe("-label:docs");
    expect(withKey('Lable:docs,"in the web:shop"', "label")).toBe('label:docs,"in the web:shop"');
    expect(withKey("lable:", "label")).toBe("label:");
  });
});

describe("waysOut", () => {
  /** Every filter and the words hide one task of three each. */
  const count = (terms: ReadonlyArray<FilterTerm>, text: string) => 3 - terms.length - (text ? 1 : 0);

  it("has what a reset brings back when there is one filter or only words", () => {
    expect(waysOut([], "rate", count)).toEqual({ one: [], reset: 3 });
    expect(waysOut(typed("label:bug"), "", count)).toEqual({ one: [], reset: 3 });
  });

  it("has each of several that brings something back alone", () => {
    const terms = typed("label:bug status:done");
    expect(waysOut(terms, "", count).one).toEqual([
      { term: terms[0], count: 2 },
      { term: terms[1], count: 2 },
    ]);
    expect(waysOut(terms, "rate", count).one.map((way) => way.term)).toEqual([...terms, null]);
    const onlyWords = waysOut(terms, "rate", (_, text) => (text ? 0 : 5));
    expect(onlyWords).toEqual({ one: [{ term: null, count: 5 }], reset: 0 });
  });
});

describe("names", () => {
  it("tells two projects of one name apart", () => {
    expect([...projectSlugs(names.projects).values()]).toEqual(["web-shop", "web-shop-2", "größe"]);
  });

  it("says a value in words", () => {
    expect(valueName("status", "in_progress", names)).toBe("In Progress");
    expect(valueName("epic", "e41", names)).toBe("One-page checkout");
    expect(valueName("updated", "<1d", names)).toBe("In the last 1 day");
    expect(valueName("due", ">3w", names)).toBe("In more than 3 weeks");
    expect(valueName("label", "bug", names)).toBe("bug");
  });

  it("finds what a mistyped word was meant to be", () => {
    expect(nearest("reviw", ["planned", "review"])).toBe("review");
    expect(nearest("lable", ["label", "tier"])).toBe("label");
    expect(nearest("owner", ["label", "tier"])).toBeNull();
    expect(nearest("ab", ["is", "has"])).toBeNull();
  });
});
