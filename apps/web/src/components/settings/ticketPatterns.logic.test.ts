import { matchTicketKey, matchTicketUrl, TICKET_SYSTEM_PRESETS, type TicketSystem } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { changeAddress, changeKeys, keysOf, readKeys, trackerLine } from "./ticketPatterns.logic";
import { addTicketSystem, updateTicketSystem } from "./ticketSystems.logic";

const preset = (label: string) =>
  addTicketSystem(
    [],
    TICKET_SYSTEM_PRESETS.find((p) => p.label === label)!,
  )[0]!;
const patched = (system: TicketSystem, change: Partial<TicketSystem>): TicketSystem => {
  const result = updateTicketSystem([system], system.id, change);
  if ("error" in result) throw new Error(result.error);
  return result.systems[0]!;
};
const withKeys = (system: TicketSystem, text: string) => patched(system, changeKeys(system, readKeys(text)));
const withAddress = (system: TicketSystem, address: string) => patched(system, changeAddress(system, address));
const keyIn = (system: TicketSystem, url: string) => matchTicketUrl(url, [system])?.key ?? null;
const takes = (system: TicketSystem, key: string) => matchTicketKey(key, [system]) !== null;

describe("the project keys a pattern stands for", () => {
  it("reads those of the presets, and of trackers added before standards were left out, as any", () => {
    for (const { system } of TICKET_SYSTEM_PRESETS) expect(keysOf(system.keyPattern)).toEqual([]);
    expect(keysOf(String.raw`[A-Z][A-Z0-9]+-\d+`)).toEqual([]);
    expect(keysOf(undefined)).toEqual([]);
  });

  it("reads one key or several, and nothing from a pattern that says more", () => {
    expect(keysOf(String.raw`SHOP-\d+`)).toEqual(["SHOP"]);
    expect(keysOf(String.raw`(?:SHOP|PAY_2)-\d+`)).toEqual(["SHOP", "PAY_2"]);
    for (const own of [
      String.raw`SHOP-\d{4}`,
      String.raw`(?:shop|SHOP)-\d+`,
      String.raw`(?!(?:OLD)-)[A-Z][A-Z0-9]+-\d+`,
      String.raw`SHOP-\d+|PAY-\d+`,
      String.raw`#\d+`,
    ])
      expect(keysOf(own)).toBeNull();
  });

  it("reads what was typed, however it is separated", () => {
    expect(readKeys(" shop, PAY;ops  shop ")).toEqual(["SHOP", "PAY", "OPS"]);
    expect(readKeys("12, ,")).toEqual([]);
  });
});

describe("a tracker's patterns", () => {
  it("takes a Jira site's issues, any project's or the ones named", () => {
    const jira = withAddress(preset("Jira"), "https://acme.atlassian.net/browse/{key}");
    expect(jira.keyPattern).toBe(preset("Jira").keyPattern);
    expect(keyIn(jira, "https://acme.atlassian.net/browse/SHOP-12?focusedId=3")).toBe("SHOP-12");
    expect(keyIn(jira, "https://other.atlassian.net/browse/SHOP-12")).toBeNull();
    expect(takes(jira, "UTF-8")).toBe(false);

    const named = withKeys(jira, "shop, pay");
    expect(keyIn(named, "https://acme.atlassian.net/browse/PAY-7")).toBe("PAY-7");
    expect(keyIn(named, "https://acme.atlassian.net/browse/OPS-7")).toBeNull();
    expect(takes(named, "SHOP-1")).toBe(true);
    expect(takes(named, "OPS-1")).toBe(false);
    // Emptied again, it takes any.
    expect(withKeys(named, "")).toEqual(jira);
  });

  it("takes a Linear issue's address with its title after the key", () => {
    const linear = withKeys(withAddress(preset("Linear"), "https://linear.app/acme/issue/{key}"), "ENG");
    expect(keyIn(linear, "https://linear.app/acme/issue/ENG-42/fix-the-cart")).toBe("ENG-42");
    expect(keyIn(linear, "https://linear.app/acme/issue/OPS-42/fix-the-cart")).toBeNull();
  });

  it("keeps taking any site while the address is still the preset's example", () => {
    const jira = withKeys(preset("Jira"), "SHOP");
    expect(keyIn(jira, "https://acme.atlassian.net/browse/SHOP-12")).toBe("SHOP-12");
    expect(keyIn(jira, "https://acme.atlassian.net/browse/PAY-12")).toBeNull();
    expect(withKeys(jira, "")).toEqual(preset("Jira"));
    const linear = withKeys(preset("Linear"), "ENG");
    expect(keyIn(linear, "https://linear.app/acme/issue/ENG-42/fix")).toBe("ENG-42");
    // And its own site's once it is given.
    const own = withAddress(jira, "https://acme.atlassian.net/browse/{key}");
    expect(keyIn(own, "https://other.atlassian.net/browse/SHOP-12")).toBeNull();
  });

  it("writes both for a tracker of one's own, from its address or its keys alone", () => {
    const blank = addTicketSystem([], null)[0]!;
    const own = withAddress(blank, "https://track.example.com/t?id={key}&view=full");
    expect(keyIn(own, "https://track.example.com/t?id=ABC-9&view=full")).toBe("ABC-9");
    expect(keyIn(own, "https://track.example.com/t?id=ABC-9b")).toBeNull();
    expect(takes(own, "ABC-9")).toBe(true);
    const plain = withAddress(blank, "https://track.example.com/(new)/{key}");
    expect(keyIn(plain, "https://track.example.com/(new)/ABC-9")).toBe("ABC-9");
    expect(withKeys(blank, "ABC")).toMatchObject({ keyPattern: String.raw`(?:ABC)-\d+` });
    expect(withKeys(blank, "ABC")).not.toHaveProperty("urlPattern");
  });

  it("never replaces one written by hand", () => {
    const own: TicketSystem = {
      ...preset("Jira"),
      keyPattern: String.raw`(?:SHOP|PAY)-\d{3,}`,
      urlPattern: String.raw`^https://jira\.acme\.com/(?:browse|issues)/([A-Z]+-\d+)`,
    };
    expect(changeKeys(own, ["OPS"])).toEqual({});
    expect(changeAddress(own, "https://x.test/{key}")).toEqual({ linkTemplate: "https://x.test/{key}" });
    // Its URL pattern alone.
    const keyed = { ...own, keyPattern: String.raw`SHOP-\d+` };
    expect(changeKeys(keyed, ["OPS"])).toEqual({ keyPattern: String.raw`(?:OPS)-\d+` });
    expect(changeAddress(keyed, "https://x.test/{key}")).toEqual({ linkTemplate: "https://x.test/{key}" });
  });

  it("leaves a tracker that only knows addresses without a key pattern", () => {
    const { keyPattern: _, ...addresses } = preset("Jira");
    expect(changeAddress(addresses, "https://x.test/{key}")).not.toHaveProperty("keyPattern");
  });
});

describe("a tracker's line in the list", () => {
  it("says which keys it takes", () => {
    expect(trackerLine(preset("Jira"))).toBe("Any project key");
    expect(trackerLine({ keyPattern: String.raw`(?:SHOP|PAY)-\d+` })).toBe("SHOP-123, PAY-123");
    expect(trackerLine({ keyPattern: String.raw`(?:A|B|C)-\d+` })).toBe("A-123, B-123…");
    expect(trackerLine({ keyPattern: String.raw`#\d+` })).toBe("Custom key pattern");
    expect(trackerLine({ urlPattern: "(x)" })).toBe("Addresses only");
    expect(trackerLine({})).toBe("Needs an address or keys");
  });
});
