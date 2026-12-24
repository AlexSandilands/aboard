import { TICKET_SYSTEM_PRESETS, type TicketSystem } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  addTicketSystem,
  newTicketSystemId,
  pickedSource,
  removeTicketSystem,
  updateTicketSystem,
} from "./ticketSystems.logic";

const jiraPreset = TICKET_SYSTEM_PRESETS.find((p) => p.system.id === "jira")!;

describe("ticket systems settings", () => {
  it("adds a preset or a blank system with an id and name no other system has", () => {
    const one = addTicketSystem([], jiraPreset);
    expect(one).toMatchObject([{ id: "jira", name: "Jira", keyPattern: jiraPreset.system.keyPattern }]);
    const two = addTicketSystem(one, jiraPreset);
    expect(two.map((s) => [s.id, s.name])).toEqual([
      ["jira", "Jira"],
      ["jira-2", "Jira 2"],
    ]);
    expect(addTicketSystem(two, null).at(-1)).toEqual({
      id: "tickets",
      name: "Tickets",
      autoLink: false,
      importTools: [],
      importInstructions: "",
    });
  });

  it("makes ids from names", () => {
    expect(newTicketSystemId("Shop Tracker!", [])).toBe("shop-tracker");
    expect(newTicketSystemId("???", [])).toBe("tickets");
    expect(newTicketSystemId("Shop", [{ id: "shop" } as TicketSystem])).toBe("shop-2");
  });

  it("validates a change before it is saved, and leaves blank fields out", () => {
    const systems = addTicketSystem([], jiraPreset);
    expect(updateTicketSystem(systems, "jira", { keyPattern: "[A-Z" })).toEqual({
      error: "Not a valid regular expression",
    });
    expect(updateTicketSystem(systems, "jira", { linkTemplate: "https://x.test/browse" })).toMatchObject({
      error: expect.stringContaining("{key}"),
    });
    const cleared = updateTicketSystem(systems, "jira", { urlPattern: " ", name: "Work" });
    expect(cleared).toMatchObject({ systems: [{ id: "jira", name: "Work" }] });
    expect("systems" in cleared && cleared.systems[0]).not.toHaveProperty("urlPattern");
  });

  it("removes a system", () => {
    const systems = addTicketSystem([], jiraPreset);
    expect(removeTicketSystem(systems, "jira")).toEqual([]);
  });
});

describe("what a link opens", () => {
  it("opens GitHub or a tracker, and the list for anything else", () => {
    expect(pickedSource("integrations.github")).toEqual({ kind: "github" });
    expect(pickedSource("integrations.github.poll-prs")).toEqual({ kind: "github" });
    expect(pickedSource("integrations.tickets.system-jira-2")).toEqual({ kind: "tracker", id: "jira-2" });
    // A tracker can have GitHub's name.
    expect(pickedSource("integrations.tickets.system-github")).toEqual({ kind: "tracker", id: "github" });
    for (const target of ["integrations.tickets", "tasks.new-tasks.issue-import", ""])
      expect(pickedSource(target)).toBeNull();
  });
});
