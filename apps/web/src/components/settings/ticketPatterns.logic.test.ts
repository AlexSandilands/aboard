import { matchTicketKey, matchTicketUrl, TICKET_SYSTEM_PRESETS, type TicketSystem } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { changeAddress, changeKeyPattern, changeKeys, keysOf, readKeys, trackerLine } from "./ticketPatterns.logic";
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
const withKeyPattern = (system: TicketSystem, pattern: string) => patched(system, changeKeyPattern(system, pattern));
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

  it("tells two trackers on one site apart by what follows the key", () => {
    const blank = addTicketSystem([], null)[0]!;
    const at = (id: string, address: string) => ({ ...withAddress(blank, address), id });
    const systems = [
      at("shop", "https://track.example.com/t?id={key}&project=shop"),
      at("pay", "https://track.example.com/t?id={key}&project=pay"),
      at("log", "https://track.example.com/t/{key}/log/"),
      at("twice", "https://track.example.com/p/{key}/i/{key}"),
    ];
    const found = (rest: string) => matchTicketUrl(`https://track.example.com/${rest}`, systems)?.system ?? null;
    expect(found("t?id=ABC-9&project=shop")).toBe("shop");
    expect(found("t?id=ABC-9&project=pay&tab=2")).toBe("pay");
    expect(found("t?id=ABC-9&project=shopping")).toBeNull();
    expect(found("t?id=ABC-9")).toBeNull();
    expect(found("t/ABC-9/log")).toBe("log");
    expect(found("t/ABC-9/log/fix-the-cart")).toBe("log");
    expect(found("p/ABC-9/i/ABC-9")).toBe("twice");
    expect(found("p/ABC-9/i/ABC-8")).toBeNull();
  });

  it("doesn't take a tracker whose address only starts the same", () => {
    const blank = addTicketSystem([], null)[0]!;
    // In this order, so the first would take the second's.
    for (const [first, second] of [
      ["t?id={key}&project=shop", "t?id={key}&project=shop.eu"],
      ["t?id={key}&project=shop", "t?id={key}&project=shop/eu"],
      ["t?id={key}&project=shop", "t?id={key}&project=shop%20eu"],
      ["t/{key}/log", "t/{key}/log.old"],
      ["t/{key}", "t/{key}.old"],
      ["#/t/{key}/log", "#/t/{key}/log.old"],
      ["#/t?id={key}&project=shop", "#/t?id={key}&project=shop.eu"],
    ] as const) {
      const systems = [first, second].map((rest, i) => ({
        ...withAddress(blank, `https://track.example.com/${rest}`),
        id: `t${i}`,
      }));
      const found = (rest: string) =>
        matchTicketUrl(`https://track.example.com/${rest.replace("{key}", "ABC-9")}`, systems);
      expect(found(first)).toEqual({ system: "t0", key: "ABC-9" });
      expect(found(second)).toEqual({ system: "t1", key: "ABC-9" });
      const more = first.includes("?") ? "&tab=2" : "/fix-the-cart";
      expect(found(first + more)).toEqual({ system: "t0", key: "ABC-9" });
    }
    const shop = withAddress(blank, "https://track.example.com/t?id={key}&project=shop");
    expect(keyIn(shop, "https://track.example.com/t?id=ABC-9&project=shop#notes")).toBe("ABC-9");
  });

  it("takes an address with or without its last slash", () => {
    const own = withAddress(addTicketSystem([], null)[0]!, "https://track.example.com/i/{key}/");
    for (const end of ["", "/", "/fix-the-cart", "?tab=2"])
      expect(keyIn(own, `https://track.example.com/i/ABC-9${end}`)).toBe("ABC-9");
  });

  it("keeps a preset's URL pattern on a tracker with no address, with the keys in it", () => {
    // As Jira was brought over from an install with no base URL.
    const { linkTemplate: _, ...jira } = preset("Jira");
    const named = withKeys(jira, "SHOP");
    expect(keyIn(named, "https://acme.atlassian.net/browse/SHOP-12")).toBe("SHOP-12");
    expect(keyIn(named, "https://acme.atlassian.net/browse/PAY-12")).toBeNull();
    expect(keyIn(withKeys(named, "PAY"), "https://acme.atlassian.net/browse/PAY-12")).toBe("PAY-12");
    expect(withKeys(named, "")).toEqual(jira);
    // Given an address, it is that site's.
    const own = withAddress(named, "https://acme.atlassian.net/browse/{key}");
    expect(keyIn(own, "https://other.atlassian.net/browse/SHOP-12")).toBeNull();
  });

  it("keeps a preset's URL pattern when the address is cleared, and drops one made from the address", () => {
    const jira = { ...preset("Jira"), linkTemplate: "https://acme.atlassian.net/browse/{key}" };
    expect(withAddress(jira, "").urlPattern).toBe(preset("Jira").urlPattern);
    const named = withAddress(withKeys(preset("Jira"), "SHOP"), "");
    expect(keyIn(named, "https://acme.atlassian.net/browse/SHOP-12")).toBe("SHOP-12");
    const own = withAddress(withKeys(jira, "SHOP"), "");
    expect(own).not.toHaveProperty("urlPattern");
    expect(withAddress(own, jira.linkTemplate)).toEqual(withKeys(jira, "SHOP"));
  });

  it("keeps the URL pattern with a key pattern edited under Advanced, and with the keys and address after it", () => {
    const at = (site: string, key: string) => `https://${site}.example.com/t/${key}`;
    const template = (site: string) => at(site, "{key}");
    const own = withAddress(addTicketSystem([], null)[0]!, template("track"));
    for (const start of [own, withAddress(preset("Jira"), template("track"))]) {
      const shop = withKeyPattern(start, String.raw`SHOP-\d+`);
      expect(keyIn(shop, at("track", "SHOP-1"))).toBe("SHOP-1");
      expect(keyIn(shop, at("track", "PAY-1"))).toBeNull();
      const pay = withKeys(shop, "PAY");
      expect(keyIn(pay, at("track", "PAY-1"))).toBe("PAY-1");
      expect(keyIn(pay, at("track", "SHOP-1"))).toBeNull();
      const moved = withAddress(pay, template("new"));
      expect(keyIn(moved, at("new", "PAY-1"))).toBe("PAY-1");
      expect(keyIn(moved, at("track", "PAY-1"))).toBeNull();
    }
    const jira = withKeyPattern(preset("Jira"), String.raw`SHOP-\d+`);
    expect(keyIn(jira, "https://acme.atlassian.net/browse/SHOP-1")).toBe("SHOP-1");
    expect(keyIn(jira, "https://acme.atlassian.net/browse/PAY-1")).toBeNull();
  });

  it("still moves the URL pattern on after a key pattern that isn't just keys", () => {
    const own = withKeys(withAddress(addTicketSystem([], null)[0]!, "https://track.example.com/t/{key}"), "SHOP");
    const custom = withKeyPattern(own, String.raw`SHOP-\d{4}`);
    expect(custom.urlPattern).toBe(own.urlPattern);
    const moved = withAddress(custom, "https://new.example.com/t/{key}");
    expect(moved.keyPattern).toBe(custom.keyPattern);
    expect(keyIn(moved, "https://new.example.com/t/SHOP-1234")).toBe("SHOP-1234");
    expect(keyIn(moved, "https://track.example.com/t/SHOP-1234")).toBeNull();
    expect(keyIn(withKeyPattern(moved, String.raw`PAY-\d+`), "https://new.example.com/t/PAY-1")).toBe("PAY-1");
  });

  it("keeps the projects of the URL pattern when the key pattern is emptied, and with the address after it", () => {
    const at = (site: string, key: string) => `https://${site}.example.com/t/${key}`;
    for (const start of [addTicketSystem([], null)[0]!, preset("Jira")]) {
      const shop = withKeys(withAddress(start, at("track", "{key}")), "SHOP");
      const emptied = withKeyPattern(shop, "");
      expect(emptied.urlPattern).toBe(shop.urlPattern);
      const moved = withAddress(emptied, at("new", "{key}"));
      expect(keyIn(moved, at("new", "SHOP-1"))).toBe("SHOP-1");
      expect(keyIn(moved, at("new", "PAY-1"))).toBeNull();
      expect(moved.keyPattern).toBeFalsy();
    }
  });

  it("never replaces one written by hand", () => {
    const own: TicketSystem = {
      ...preset("Jira"),
      keyPattern: String.raw`(?:SHOP|PAY)-\d{3,}`,
      urlPattern: String.raw`^https://jira\.acme\.com/(?:browse|issues)/([A-Z]+-\d+)`,
    };
    expect(changeKeys(own, ["OPS"])).toEqual({});
    expect(changeAddress(own, "https://x.test/{key}")).toEqual({ linkTemplate: "https://x.test/{key}" });
    expect(changeKeyPattern(own, String.raw`OPS-\d+`)).toEqual({ keyPattern: String.raw`OPS-\d+` });
    // Its URL pattern alone.
    const keyed = { ...own, keyPattern: String.raw`SHOP-\d+` };
    expect(changeKeyPattern(keyed, String.raw`OPS-\d+`)).toEqual({ keyPattern: String.raw`OPS-\d+` });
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
