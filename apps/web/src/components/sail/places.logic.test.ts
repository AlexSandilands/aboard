import {
  ANY_MACHINE_IS_FOR_TASKS,
  SAIL_FIX_PRS,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  type SailPlace,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { placeLine, placesInfo, placesOf } from "./places.logic";

const place = (over: Partial<SailPlace> = {}): SailPlace => ({
  automation: SAIL_ORCHESTRATE,
  projectId: "p",
  on: true,
  machineId: "m",
  machineName: "engine",
  source: "project",
  picked: null,
  wait: null,
  timeZone: "Asia/Tokyo",
  nextAt: null,
  ...over,
});

describe("placeLine", () => {
  it("names the machine, and whose choice it is", () => {
    expect(placeLine(place())).toEqual({ tone: "info", text: "engine, the project's machine." });
    expect(placeLine(place({ source: "automation", picked: "m" })).text).toBe("engine.");
  });

  it("asks for a machine where there is none", () => {
    expect(
      placeLine(
        place({ machineId: null, machineName: null, wait: { reason: "no-machine", detail: "Choose a machine" } }),
      ),
    ).toEqual({ tone: "warning", text: "Choose a machine: nothing runs until you do." });
  });

  it("says what still runs without one: work on a task that has its own", () => {
    const none = { machineId: null, machineName: null, wait: { reason: "no-machine" as const, detail: "" } };
    const onTasks = { trigger: { kind: "blocker_finished" as const } };
    const nightly = { trigger: { kind: "schedule" as const, schedule: { kind: "hourly" as const, everyHours: 24 } } };
    expect(placeLine(place({ ...none, automation: "custom:a" }), onTasks).text).toBe(
      "Choose a machine: until you do, it runs only for a task that has one.",
    );
    expect(placeLine(place({ ...none, automation: "custom:a" }), nightly).text).toBe(
      "Choose a machine: nothing runs until you do.",
    );
    expect(placeLine(place({ ...none, automation: SAIL_REVIEW_PRS })).text).toBe(
      "Choose a machine: other people's pull requests aren't reviewed until you do.",
    );
  });

  it("says that a project's Any machine doesn't pick for work without a task", () => {
    const wait = { reason: "no-machine" as const, detail: ANY_MACHINE_IS_FOR_TASKS };
    expect(placeLine(place({ machineId: null, machineName: null, wait })).text).toBe(
      "Choose a machine for it: Any machine picks one only for tasks, so nothing runs until you do.",
    );
  });

  it("asks for none where no machine can have the project", () => {
    const wait = { reason: "no-repository" as const, detail: "No repository, so no machine can work on it" };
    expect(placeLine(place({ machineId: null, machineName: null, wait }))).toEqual({
      tone: "info",
      text: "No repository, so no machine can work on it.",
    });
  });

  it("says what it waits for", () => {
    expect(placeLine(place({ wait: { reason: "offline", detail: "engine is offline" } }))).toEqual({
      tone: "warning",
      text: "Waiting for engine: engine is offline.",
    });
    expect(
      placeLine(place({ wait: { reason: "letting-go", detail: "Waiting for laptop to let go of it" } })).text,
    ).toBe("Waiting for laptop to let go of it.");
  });

  it("gives the next run in the machine's time, naming its zone when the browser is in another", () => {
    const next = place({ nextAt: "2026-06-14T23:00:00.000Z" });
    expect(placeLine(next, undefined, "Europe/London").text).toMatch(/Next run Monday.* 08:00 \(Asia\/Tokyo\)\.$/);
    expect(placeLine(next, undefined, "Asia/Tokyo").text).toMatch(/Next run Monday.* 08:00\.$/);
  });
});

describe("placesOf", () => {
  it("lists the projects it is on in, in the order given", () => {
    const places = [place(), place({ projectId: "q" }), place({ projectId: "off", on: false })];
    const projects = ["q", "off", "p"].map((id) => ({ id, title: id }));
    expect(placesOf(places, SAIL_ORCHESTRATE, projects).map((p) => p.title)).toEqual(["q", "p"]);
  });
});

describe("placesInfo", () => {
  it("has nothing to say of work that always has a task", () => {
    expect(placesInfo(SAIL_FIX_PRS, undefined)).toBeNull();
    expect(placesInfo(SAIL_ORCHESTRATE, undefined)).toContain("unless you pick another");
  });
});
