import type { AutomationRequest, CustomDefinition } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { approvalLine, requestPlaces } from "./automationRequest.logic";

const definition = (trigger: CustomDefinition["trigger"]): CustomDefinition => ({
  name: "Tidy",
  trigger,
  filters: { labels: [], epicTasks: true },
  action: { kind: "shell", command: "tidy", timeoutSeconds: 60, inputs: [] },
});
const nightly = definition({ kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } });
const request = (over: Partial<AutomationRequest> = {}): AutomationRequest => ({
  automationId: "a",
  kind: "switch_on",
  version: "v",
  current: nightly,
  next: nightly,
  everywhere: false,
  projects: [{ id: "p", title: "Alpha", machineId: "m", machineName: "engine" }],
  boards: [],
  live: false,
  refusal: null,
  note: "",
  by: null,
  at: null,
  skill: null,
  ...over,
});

describe("requestPlaces", () => {
  it("lists the projects with their machines", () => {
    expect(requestPlaces(request())).toEqual({
      heading: "In one project:",
      rows: [{ id: "p", title: "Alpha", where: "on engine", tone: "info" }],
      note: null,
    });
  });

  it("names the other boards it runs on", () => {
    const boards = ["Side", "Home"];
    expect(requestPlaces(request({ everywhere: true, boards }))).toMatchObject({
      heading: "In every project, ones you add later too:",
      note: 'It runs in projects of the boards "Side", "Home" too.',
    });
    expect(requestPlaces(request({ kind: "change", live: true, projects: [], boards: ["Side"] }))).toMatchObject({
      heading: "In no project of this board.",
      note: 'It runs in projects of the board "Side".',
    });
  });

  it("says when only an epic of the project is covered", () => {
    const alpha = { id: "p", title: "Alpha", machineId: "m", machineName: "engine", epics: ["Checkout"] };
    expect(requestPlaces(request({ projects: [alpha] })).rows).toMatchObject([
      { title: "Alpha, only in its epic Checkout", where: "on engine" },
    ]);
  });

  it("asks for no machine where none can have the project", () => {
    const general = { id: "g", title: "General", machineId: null, machineName: null, noRepository: true };
    expect(requestPlaces(request({ projects: [general] }))).toMatchObject({
      rows: [{ where: "No repository, so no machine can work on it", tone: "info" }],
      note: null,
    });
  });

  it("warns of a folder on a machine its list leaves out", () => {
    const notes = { id: "n", title: "Notes", machineId: "s", machineName: "shuttle", leftOut: true };
    expect(requestPlaces(request({ projects: [notes] }))).toMatchObject({
      rows: [{ where: "Its folder is on shuttle, which this automation isn't allowed to run on", tone: "warning" }],
      note: "Where the folder's machine is left out, nothing runs until you let it run on that machine.",
    });
  });

  it("says what waits for a machine, and that a task's own machine wins", () => {
    const places = requestPlaces(
      request({
        everywhere: true,
        next: definition({ kind: "blocker_finished" }),
        projects: [{ id: "p", title: "Alpha", machineId: null, machineName: null }],
      }),
    );
    expect(places.heading).toBe("In every project, ones you add later too:");
    expect(places.note).toBe(
      "A task that is set to a machine has it run there instead. Without a machine it waits until you choose one.",
    );
  });

  it("says when a yes would have it run nowhere", () => {
    expect(requestPlaces(request({ projects: [], refusal: "It is off: switch it on in Settings" }))).toEqual({
      heading: "In no project of this board.",
      rows: [],
      note: null,
    });
  });

  it("says a change to one that is off leaves it off", () => {
    expect(requestPlaces(request({ kind: "change", projects: [] }))).toMatchObject({
      heading: "It is off, and stays off.",
      note: null,
    });
  });
});

describe("approvalLine", () => {
  it("says how the yes was given", () => {
    const by = { kind: "connector", id: "c", name: "Claude" } as const;
    expect(approvalLine({ how: "spoken", by, at: "", change: false })).toBe(
      "Switched on after your spoken yes, through Claude",
    );
    expect(approvalLine({ how: "page", by, at: "", change: true })).toBe("Last change applied by you, on this page");
  });
});
