import { folderLeftOut, SAIL_FIX_PRS, SAIL_ORCHESTRATE, SAIL_REVIEW_PRS, type SailPlace } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { CHOOSE_SEVERAL, machineChoices, placeLine, placesInfo, placesOf, PROJECTS_MACHINE } from "./places.logic";

const place = (over: Partial<SailPlace> = {}): SailPlace => ({
  automation: SAIL_ORCHESTRATE,
  projectId: "p",
  on: true,
  machineId: "m",
  machineName: "engine",
  any: false,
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

  it("says on Any machine that each run picks one, and which it would now", () => {
    expect(placeLine(place({ any: true }))).toEqual({
      tone: "info",
      text: "Any machine, the project's choice: each run picks one, now engine.",
    });
    expect(placeLine(place({ any: true, source: "automation", picked: "any" })).text).toBe(
      "Any machine: each run picks one, now engine.",
    );
  });

  it("names the project's list of machines", () => {
    expect(placeLine(place({ any: true, list: "engine or bridge" })).text).toBe(
      "engine or bridge, the project's choice: each run picks one, now engine.",
    );
    expect(placeLine(place({ any: true, list: "Any but shuttle", source: "automation" })).text).toBe(
      "Any but shuttle: each run picks one, now engine.",
    );
  });

  it("says on Any machine why none can take it now", () => {
    const wait = { reason: "none-free" as const, detail: "engine has no free slot" };
    expect(placeLine(place({ any: true, machineId: null, machineName: null, wait }))).toEqual({
      tone: "warning",
      text: "Any machine, the project's choice: none can take it now (engine has no free slot).",
    });
  });

  it("asks for none where no machine can have the project", () => {
    const wait = { reason: "no-repository" as const, detail: "No repository, so no machine can work on it" };
    expect(placeLine(place({ machineId: null, machineName: null, wait }))).toEqual({
      tone: "info",
      text: "No repository, so no machine can work on it.",
    });
  });

  it("says that its list leaves out the folder's machine", () => {
    const wait = { reason: "left-out" as const, detail: folderLeftOut("engine") };
    expect(placeLine(place({ wait }))).toEqual({
      tone: "warning",
      text: "Its folder is on engine, which this automation isn't allowed to run on: nothing runs until you let it.",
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

  it("gives the next run in the board's time, naming its zone when the browser is in another", () => {
    const next = place({ nextAt: "2026-06-14T23:00:00.000Z" });
    // Monday 08:00 in Tokyo, in the browser's own language and digits.
    const when = new Intl.DateTimeFormat(undefined, {
      weekday: "long",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "Asia/Tokyo",
    }).format(new Date(next.nextAt!));
    expect(placeLine({ ...next, any: true }, undefined, "Asia/Tokyo").text).toBe(
      `Any machine, the project's choice: each run picks one, now engine. Next run ${when}.`,
    );
    expect(placeLine(next, undefined, "Europe/London").text).toMatch(` Next run ${when} (Asia/Tokyo).`);
    expect(placeLine(next, undefined, "Asia/Tokyo").text.endsWith(` Next run ${when}.`)).toBe(true);
  });
});

describe("machineChoices", () => {
  const engine = { id: "e", name: "engine" };
  const machines = [engine, { id: "b", name: "bridge" }, { id: "s", name: "shuttle" }, { id: "a", name: "atlas" }];
  const labels = (value: string | null, of = machines) => machineChoices(value, of, "Project's machine");

  it("offers a list beside the machines, and names the one chosen", () => {
    expect(labels(null).current).toBe(PROJECTS_MACHINE);
    expect(labels(null).options.map((o) => o.label)).toEqual([
      "Project's machine",
      "Any machine",
      "Several machines…",
      "engine",
      "bridge",
      "shuttle",
      "atlas",
    ]);
    const { current, options } = labels("only:a,b,e,s");
    expect(current).toBe("only:a,b,e,s");
    // Beside Several machines…, which opens the chooser again.
    expect(options.slice(2, 4)).toEqual([
      { value: current, label: "engine, bridge or 2 more", title: "engine, bridge, shuttle or atlas" },
      { value: CHOOSE_SEVERAL, label: "Several machines…" },
    ]);
    expect(labels("except:s").options[2]!.label).toBe("Any but shuttle");
  });

  it("keeps a list whose machines were removed, but not a machine that was", () => {
    expect(labels("only:gone")).toMatchObject({ current: "only:gone" });
    expect(labels("only:gone").options[2]!.label).toBe("No machine left");
    expect(labels("gone").current).toBe(PROJECTS_MACHINE);
  });

  it("offers no list with one machine, unless one was saved before", () => {
    const has = (value: string | null) => labels(value, [engine]).options.some((o) => o.value === CHOOSE_SEVERAL);
    expect([has(null), has("any"), has("except:e")]).toEqual([false, false, true]);
  });
});

describe("placesOf", () => {
  it("lists the projects it is on in, in the order given", () => {
    const places = [place(), place({ projectId: "q" }), place({ projectId: "off", on: false })];
    const projects = ["q", "off", "p"].map((id) => ({ id, title: id }));
    expect(placesOf(places, SAIL_ORCHESTRATE, projects).map((p) => p.title)).toEqual(["q", "p"]);
  });

  it("offers no pick of a machine for a folder project, which only its own machine can work on", () => {
    const places = [place(), place({ projectId: "notes" })];
    const projects = ["p", "notes"].map((id) => ({ id, title: id }));
    const rows = placesOf(places, SAIL_ORCHESTRATE, projects, new Set(["notes"]));
    expect(rows.map((r) => [r.title, r.pickable])).toEqual([
      ["p", true],
      ["notes", false],
    ]);
    // But a list that leaves that machine out can be changed.
    const wait = { reason: "left-out" as const, detail: folderLeftOut("engine") };
    const out = placesOf([place({ projectId: "notes", wait })], SAIL_ORCHESTRATE, projects, new Set(["notes"]));
    expect(out.map((r) => r.pickable)).toEqual([true]);
  });
});

describe("placesInfo", () => {
  it("has nothing to say of work that always has a task", () => {
    expect(placesInfo(SAIL_FIX_PRS, undefined)).toBeNull();
    expect(placesInfo(SAIL_ORCHESTRATE, undefined)).toContain("unless you pick another");
    expect(placesInfo(SAIL_ORCHESTRATE, undefined)).toContain("Any machine");
  });
});
