import { TICKET_SYSTEM_PRESETS, type TicketSystem } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { changeAddress, changeKeyPattern, changeKeys } from "./ticketPatterns.logic";
import { addTicketSystem } from "./ticketSystems.logic";

const preset = (label: string) =>
  addTicketSystem(
    [],
    TICKET_SYSTEM_PRESETS.find((p) => p.label === label)!,
  )[0]!;

describe("a tracker's patterns", () => {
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
});
