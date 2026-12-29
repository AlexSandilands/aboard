import { describe, expect, it } from "vitest";
import { spellCheckLanguages } from "./spellCheckLanguages.logic.ts";

// Some of what Electron 45 lists.
const available = ["de", "de-DE", "en", "en-AU", "en-CA", "en-GB", "en-US", "es", "es-419", "es-MX", "fr", "pt-BR"];
const pick = (preferred: string[], current = ["en-US"], locale = "en-US", last: string[] | null = null) =>
  spellCheckLanguages({ current, last, locale, preferred, available });

describe("spellCheckLanguages", () => {
  it("checks New Zealand's English with the British dictionary", () => {
    // As Linux gives them.
    expect(pick(["en-NZ", "en-NZ", "en", "en"])).toEqual(["en-GB"]);
  });

  it("uses a region's own dictionary", () => {
    expect(pick(["en-GB", "en"])).toEqual(["en-GB"]);
    expect(pick(["en_AU.UTF-8"])).toEqual(["en-AU"]);
    expect(pick(["es-MX"], ["es-419"], "es-419")).toEqual(["es-MX"]);
  });

  it("keeps American English where it is written or no region is named", () => {
    expect(pick(["en-US"], ["en-GB"], "en-GB")).toEqual(["en-US"]);
    expect(pick(["en-PH"], ["en-GB"], "en-GB")).toEqual(["en-US"]);
    expect(pick(["en"], ["en-GB"], "en-GB")).toEqual(["en-US"]);
  });

  it("checks with every language the system prefers, in its order", () => {
    expect(pick(["de-AT", "en-NZ", "fr-CA"])).toEqual(["de", "en-GB", "fr"]);
    expect(pick(["pt"])).toEqual(["pt-BR"]);
  });

  it("skips a language with no dictionary", () => {
    expect(pick(["ja-JP"])).toEqual(["en-US"]);
    expect(pick(["ja-JP", "en-NZ"])).toEqual(["en-GB"]);
  });

  it("leaves a list that something else changed alone", () => {
    expect(pick(["en-NZ"], ["fr"])).toBeNull();
    expect(pick(["en-NZ"], ["en-US", "de"])).toBeNull();
    expect(pick(["en-NZ"], ["fr"], "en-US", ["en-GB"])).toBeNull();
  });

  it("follows the system when its languages change after the app picked", () => {
    expect(pick(["de-DE"], ["en-GB"], "de", ["en-GB"])).toEqual(["de-DE"]);
    expect(pick(["fr-FR"], ["de", "en-GB"], "fr", ["de", "en-GB"])).toEqual(["fr"]);
  });
});
