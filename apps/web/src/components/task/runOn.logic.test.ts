import { machineWait, SailLimits, type Machine, type MoveCheck, type TaskHold } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  movingText,
  offlineCallout,
  anyMachineNeed,
  anyPreviewText,
  cardListWords,
  choiceName,
  isChosen,
  severalChoice,
  severalRows,
  severalStart,
  epicRunOnChipText,
  canChooseRunOn,
  canMoveForSession,
  canPlaceNow,
  moveBlocker,
  moveOptions,
  moveStartBranch,
  moveStatus,
  withMoveSessionBranch,
  withMoveT3Branch,
  heldLabel,
  sessionMachine,
  stripShowsMachine,
  machineNumberParts,
  machineNeed,
  MACHINE_LIMIT_MAX,
  stepLimit,
  placementOf,
  placementOffline,
  placeNowTitle,
  placeOptions,
  stuckPrHandOver,
  placementTitle,
  heldSinceText,
  pendingCloneOutcome,
  pickOutcome,
  ranLabel,
  reassignOptions,
  reassignText,
  runOnChipText,
  type CheckoutOf,
  runOnGroups,
  runOnOptions,
  runOnPick,
  runsOnMachines,
  setUpProblem,
  setUpReason,
  OTHER_MACHINES_FOLDER,
  withFolder,
  withoutPlace,
  type Placement,
} from "./runOn.logic";

const machine = (id: string, connection: Machine["connection"] = "connected") => ({
  id,
  name: id,
  prefix: id.slice(0, 1).toUpperCase(),
  connection,
  lastSeenAt: null,
});
const engine = machine("engine");
const studio = machine("studio", "unreachable");
const machines = [engine, studio];
const project = { workspaceRoot: "/work/app", runOn: null };
const task = (patch: Partial<Parameters<typeof placementOf>[0]> = {}) => ({
  kind: "task" as const,
  manual: false,
  archivedAt: null,
  status: "planned" as const,
  runOn: null,
  hold: null,
  ...patch,
});
const hold = (machineId = "engine"): TaskHold => ({
  machineId,
  machineName: machineId,
  since: "2026-11-15T10:00:00.000Z",
});

describe("where a task back from its machine ran", () => {
  const ranOn = { machineId: "engine", machineName: "Engine (old name)", prefix: "E" };

  it("keeps the machine as history once nothing holds the task, with its current name", () => {
    const placement = placementOf(task({ status: "done", ranOn }), project, machines);
    expect(placement).toEqual({ state: "ran", machineName: "engine", prefix: "E" });
    expect(ranLabel(placement as Extract<Placement, { state: "ran" }>)).toBe("Ran on engine");
    expect(placementTitle(placement)).toBe("Ran on engine. It's back on this board now.");
    expect(machineNumberParts({ number: 198 }, placement as Exclude<Placement, { state: "here" | "any" }>)).toEqual({
      letter: "E",
      rest: "198",
    });
  });

  it("keeps the colour of a machine the board still has, and none for one it doesn't", () => {
    const colored = [{ ...engine, color: 210 }];
    expect(placementOf(task({ status: "done", ranOn }), project, colored)).toMatchObject({ color: 210 });
    expect(placementOf(task({ status: "done", ranOn }), project, [])).not.toHaveProperty("color");
    // Held or about to start, it is the machine's own.
    expect(placementOf(task({ status: "in_progress", hold: hold() }), project, colored)).toMatchObject({
      machine: { color: 210 },
    });
    expect(placementOf(task({ runOn: "engine" }), project, colored)).toMatchObject({ machine: { color: 210 } });
  });

  it("is offline for a task that would start on a machine that can't be reached, as for one it holds", () => {
    const will = placementOf(task({ runOn: "studio" }), project, machines);
    expect(will.state).toBe("will");
    expect(placementOffline(will)).toBe(true);
    expect(placementTitle(will)).toMatch(/ studio can't be reached now\.$/);
    expect(placementOffline(placementOf(task({ hold: hold("studio") }), project, machines))).toBe(true);

    const ready = placementOf(task({ runOn: "engine" }), project, machines);
    expect(placementOffline(ready)).toBe(false);
    expect(placementTitle(ready)).not.toContain("can't be reached");
    expect(placementOffline(placementOf(task({ hold: hold() }), project, machines))).toBe(false);
    // History and Any machine have no machine to reach.
    expect(placementOffline(placementOf(task({ status: "done", ranOn }), project, machines))).toBe(false);
    expect(placementOffline(placementOf(task({ runOn: "any" }), project, machines))).toBe(false);
  });

  it("keeps the name and letter it ran under for a machine the board no longer has", () => {
    expect(
      placementOf(
        task({ status: "done", archivedAt: "2026-11-20", ranOn: { ...ranOn, machineId: null } }),
        project,
        machines,
      ),
    ).toEqual({
      state: "ran",
      machineName: "Engine (old name)",
      prefix: "E",
    });
  });

  it("gives way to a hold, and to where a reopened task will start", () => {
    expect(placementOf(task({ status: "in_progress", ranOn, hold: hold() }), project, machines).state).toBe("held");
    expect(placementOf(task({ ranOn, runOn: "engine" }), project, machines).state).toBe("will");
    // Reopened and set to run here: still shows where it ran before.
    expect(placementOf(task({ ranOn, runOn: "here" }), project, machines).state).toBe("ran");
  });
});

describe("placementOf", () => {
  it("is on no machine unless the task, then its project, names one", () => {
    expect(placementOf(task(), project, machines)).toEqual({ state: "here" });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
      source: "task",
    });
    expect(placementOf(task(), { ...project, runOn: "engine" }, machines)).toEqual({
      state: "will",
      machine: engine,
      source: "project",
    });
    expect(placementOf(task({ runOn: "here" }), { ...project, runOn: "engine" }, machines)).toEqual({ state: "here" });
  });

  it("stays here once the task started here, whatever it was set to", () => {
    expect(placementOf(task({ status: "in_progress", runOn: "engine" }), project, machines)).toEqual({ state: "here" });
  });

  it("says which machine holds the task, and whether it can be reached", () => {
    expect(placementOf(task({ status: "in_progress", hold: hold() }), project, machines)).toMatchObject({
      state: "held",
      machineName: "engine",
      offline: false,
    });
    expect(placementOf(task({ hold: hold("studio") }), project, machines)).toMatchObject({ offline: true });
  });
});

describe("Any machine (ADR 0039)", () => {
  const pick = (machineId: string | null) => ({
    machineId,
    machineName: machineId ?? "",
    reason: "the most free slots",
    at: "2026-12-15T10:00:00.000Z",
  });

  it("follows the task, then its epic, then its project, and waits for the pick on a cloud board", () => {
    expect(placementOf(task({ runOn: "any" }), project, machines)).toEqual({
      state: "any",
      source: "task",
      runOn: "any",
    });
    expect(placementOf(task({ epicRunOn: "any" }), { ...project, runOn: "engine" }, machines)).toMatchObject({
      state: "any",
      source: "epic",
    });
    expect(placementOf(task(), { ...project, runOn: "any" }, machines)).toMatchObject({
      state: "any",
      source: "project",
    });
    // A task's own machine wins over its epic's Any machine.
    expect(placementOf(task({ runOn: "engine", epicRunOn: "any" }), project, machines)).toMatchObject({
      state: "will",
      machine: engine,
    });
    // An epic's machine wins over the project's.
    expect(placementOf(task({ epicRunOn: "engine" }), { ...project, runOn: "any" }, machines)).toMatchObject({
      state: "will",
      machine: engine,
    });
  });

  it("shows the picked machine while the task goes there, and waits again once that pick is dropped", () => {
    const picked = placementOf(task({ runOn: "any", machinePick: pick("engine") }), project, machines);
    expect(picked).toMatchObject({ state: "will", machine: engine, picked: true });
    expect(runOnChipText(picked)).toEqual({ full: "Going to engine", short: "engine" });
    expect(placementOf(task({ runOn: "any", machinePick: pick(null) }), project, machines)).toMatchObject({
      state: "any",
    });
  });

  it("says why the board picked the machine that holds it", () => {
    const held = placementOf(task({ runOn: "any", hold: hold(), machinePick: pick("engine") }), project, machines);
    expect(placementTitle(held)).toBe(
      "engine runs this task: its work goes there, and every change to it is made here. The board picked it: " +
        "the most free slots.",
    );
  });

  it("reads as Any machine on the chip, with no letter on the card and no wait of its own", () => {
    const any = placementOf(task({ runOn: "any" }), project, machines);
    expect(runOnChipText(any)).toEqual({ full: "Run on any machine", short: "Any" });
    expect(placementTitle(any)).toMatch(/^Runs on any machine: when Sail or a session starts it/);
    expect(placementTitle(placementOf(task({ epicRunOn: "any" }), project, machines))).toMatch(
      /^Runs on any machine, as its epic says/,
    );
    expect(machineNeed(task({ runOn: "any" }), { ...project, id: "p", title: "App" }, [])).toBeNull();
  });

  it("is a choice, and an epic's menu has no 'no machine'", () => {
    const cloud = runOnOptions({ ...project, runOn: "any" }, machines, undefined, undefined);
    expect(cloud.slice(0, 3)).toMatchObject([
      { value: null, label: "Project default", detail: "Any machine" },
      { value: "here", label: "No machine" },
      { value: "any", label: "Any machine" },
    ]);
    const inEpic = runOnOptions(project, machines, undefined, undefined, undefined, { epicRunOn: "engine" });
    expect(inEpic[0]).toMatchObject({ value: null, label: "Epic's choice", detail: "engine" });
    const forEpic = runOnOptions(project, machines, undefined, undefined, undefined, { epic: true });
    expect(forEpic.map((o) => o.value).slice(0, 2)).toEqual([null, "any"]);
  });

  // U9: a task's menu said "No machine" twice, once as the default's detail and once as its own choice.
  it("tells the project default and no machine apart in a task's menu", () => {
    const [byDefault, none] = runOnOptions(project, machines, undefined, undefined, undefined, { task: true });
    expect(byDefault).toMatchObject({ label: "Project default", detail: "None set" });
    expect(none).toMatchObject({ value: "here", label: "No machine", detail: "Even if the project has a default" });
  });

  it("offers only the machine a project's folder is on, on a cloud board", () => {
    const notes = {
      workspaceRoot: null,
      runOn: "engine",
      onMachine: { machineId: "engine", folder: "/home/me/notes" },
    };
    expect(runsOnMachines(notes)).toBe(true);
    const options = runOnOptions(notes, [engine, machine("bridge")], undefined, undefined);
    expect(options.map((o) => [o.value, o.disabled])).toEqual([
      [null, false],
      ["engine", false],
      ["bridge", true],
    ]);
    expect(options[2]).toMatchObject({ detail: OTHER_MACHINES_FOLDER, group: "waiting", needsSetUp: false });
    // Its card says the task goes nowhere else, not that another machine can be chosen.
    expect(placementTitle(placementOf(task({}), notes, machines))).toMatch(
      /^Runs on engine, where its project's folder is: .* and to no other machine\./,
    );
  });

  it("says why the board picked the machine, and whose choice a machine is", () => {
    const picked = placementOf(task({ runOn: "any", machinePick: pick("engine") }), project, machines);
    expect(placementTitle(picked)).toBe(
      "Going to engine: the board picked it to run this task (the most free slots), and hands it over now.",
    );
    const fromEpic = placementOf(task({ epicRunOn: "engine" }), project, machines);
    expect(placementTitle(fromEpic)).toMatch(/^Runs on engine, as its epic says: it goes there/);
    expect(placementTitle(placementOf(task({ runOn: "engine" }), project, machines))).toMatch(
      /^Runs on engine: it goes there/,
    );
  });

  it("waits for a machine, saying why, when the board's preview finds none", () => {
    const none = { machineId: null, reason: "engine is offline; studio has no free slot", skipped: [] };
    const any = task({ runOn: "any" });
    expect(anyMachineNeed(any, project, machines, none)).toEqual({
      kind: "no-machine",
      title: "Waiting for a machine",
      detail: "engine is offline; studio has no free slot.",
    });
    const noProvider = { machineId: null, reason: "no provider is switched on (engine)", skipped: [] };
    expect(anyMachineNeed(any, project, machines, noProvider)?.detail).toMatch(/^No provider is switched on/);
    // One can take it, it isn't on Any machine, or it started: nothing to say.
    const some = { machineId: "engine", name: "engine", reason: "the most free slots (2)", runnersUp: [] };
    expect(anyMachineNeed(any, project, machines, some)).toBeNull();
    expect(anyMachineNeed(task({ runOn: "engine" }), project, machines, none)).toBeNull();
    expect(anyMachineNeed(task({ runOn: "any", status: "in_progress" }), project, machines, none)).toBeNull();
    const placement = placementOf(any, project, machines);
    expect(runOnChipText(placement, true)).toEqual({ full: "Waiting for a machine", short: "Any" });
  });

  it("previews in the hand-off window where a session started now would go", () => {
    expect(anyPreviewText(undefined)).toEqual({ label: "Any machine", title: null });
    expect(
      anyPreviewText({ machineId: "engine", name: "engine", reason: "the most free slots (2)", runnersUp: [] }),
    ).toEqual({
      label: "Any machine: engine",
      title:
        "Started now, it goes to engine: the most free slots (2). The board picks again as it starts, with the latest " +
        "word of each machine.",
    });
    expect(anyPreviewText({ machineId: null, reason: "engine is offline", skipped: [] })).toEqual({
      label: "Any machine: none free",
      title: "No machine can take it now: engine is offline.",
    });
  });

  it("names where an epic's tasks run: its own choice, or its project's", () => {
    // code-web-astra R9: the epic's chip has the task's name, Run on; the tooltip says it is for its tasks.
    expect(epicRunOnChipText("any", project, machines)).toMatchObject({ full: "Run on any machine", short: "Any" });
    expect(epicRunOnChipText("engine", project, machines)).toMatchObject({ full: "Run on engine", short: "engine" });
    const followed = epicRunOnChipText(null, { runOn: "studio" }, machines);
    expect(followed).toMatchObject({ full: "Run on", short: "Run on" });
    expect(followed.title).toContain("where its project's do (studio)");
    expect(epicRunOnChipText(null, project, machines).title).toContain("(no machine yet)");
  });
});

describe("several machines (ADR 0054)", () => {
  const bridge = machine("bridge");
  const shuttle = { ...machine("shuttle"), takesWork: "picked" as const };
  const all = [engine, bridge, shuttle];
  const only = "only:bridge,engine";
  const except = "except:shuttle";

  it("reads in a few words on the chip and the card, and in full in the tooltip", () => {
    const two = placementOf(task({ runOn: only }), project, all);
    expect(runOnChipText(two)).toEqual({ full: "Run on engine or bridge", short: "engine or bridge" });
    expect(cardListWords(two)?.short).toBe("engine or bridge");
    expect(placementTitle(two)).toMatch(/^Runs on engine or bridge: when Sail or a session starts it, the board picks/);
    const but = placementOf(task({ epicRunOn: except }), project, all);
    expect(runOnChipText(but)).toEqual({ full: "Run on any but shuttle", short: "Any but shuttle" });
    expect(cardListWords(but)?.short).toBe("Any but shuttle");
    expect(placementTitle(but)).toMatch(/^Runs on any machine but shuttle, as its epic says: /);
  });

  it("leaves a project's list off each of its cards, and Any machine too", () => {
    expect(cardListWords(placementOf(task(), { ...project, runOn: only }, all))).toBeNull();
    expect(cardListWords(placementOf(task({ runOn: "any" }), project, all))).toBeNull();
    expect(cardListWords(placementOf(task({ runOn: only, status: "in_progress" }), project, all))).toBeNull();
  });

  it("names the list on an epic, and as what a default follows", () => {
    expect(epicRunOnChipText(except, project, all)).toMatchObject({
      full: "Run on any but shuttle",
      short: "Any but shuttle",
    });
    expect(epicRunOnChipText(only, project, all).title).toMatch(/^This epic's tasks run on engine or bridge, unless/);
    expect(epicRunOnChipText(null, { runOn: except }, all).title).toContain("(Any but shuttle)");
    expect(runOnOptions({ ...project, runOn: only }, all)[0]).toMatchObject({ detail: "engine or bridge" });
    expect(choiceName("only:gone", all)).toBe("No machine left");
  });

  it("says why it waits: for the machines on the list, or for others once they are gone", () => {
    const none = { machineId: null, reason: "engine is offline; bridge is offline", skipped: [] };
    expect(anyMachineNeed(task({ runOn: only }), project, all, none)).toMatchObject({
      title: "Waiting for engine or bridge",
      detail: "engine is offline; bridge is offline.",
    });
    expect(anyMachineNeed(task({ runOn: except }), project, all, none)?.title).toBe("Waiting for any but shuttle");
    expect(runOnChipText(placementOf(task({ runOn: only }), project, all), true).full).toBe(
      "Waiting for engine or bridge",
    );
    const gone = placementOf(task({ runOn: "only:gone" }), { ...project, runOn: "engine" }, all);
    expect(gone).toMatchObject({ state: "any", source: "task", list: { empty: true } });
    expect(runOnChipText(gone).full).toBe("No machine left");
    expect(anyMachineNeed(task({ runOn: "only:gone" }), project, all, none)?.title).toBe("No machine left");
    expect(placementTitle(gone)).toBe("Every machine on its list has been removed. It waits until you choose others.");
  });

  it("previews the pick among them in the hand-off window", () => {
    const { list } = placementOf(task({ runOn: only }), project, all) as Extract<Placement, { state: "any" }>;
    const pick = { machineId: "bridge", name: "bridge", reason: "the most free slots", runnersUp: [] };
    expect(anyPreviewText(undefined, list).label).toBe("engine or bridge");
    expect(anyPreviewText(pick, list).label).toBe("engine or bridge: bridge");
    expect(anyPreviewText({ machineId: null, reason: "x", skipped: [] }, list).label).toBe(
      "engine or bridge: none free",
    );
  });

  it("is one entry of the menu, ticked for a list, which isn't offered with one machine or for a folder", () => {
    const several = (value: string | null, of = all) =>
      runOnOptions(project, of, undefined, undefined, undefined, { value }).find((o) => o.several);
    expect(several(null)).toMatchObject({ detail: "Only some, or any but some" });
    expect(several(only)).toMatchObject({ detail: "engine or bridge" });
    expect(isChosen(several(only)!, only)).toBe(true);
    expect(isChosen(several(null)!, "any")).toBe(false);
    expect(several(null, [engine])).toBeUndefined();
    expect(several(only, [engine])).toBeDefined();
    const folder = { ...project, onMachine: { machineId: "engine", folder: "/x" } };
    expect(runOnOptions(folder, all).some((o) => o.several)).toBe(false);
    // Neither a move nor a reassignment goes to a list.
    expect(moveOptions(task({ status: "in_progress" }), "#1", project, all).some((o) => o.several)).toBe(false);
    expect(placeOptions(project, all).map((o) => o.value)).toEqual(["engine", "bridge", "shuttle"]);
  });

  it("says on Any machine which machines it leaves out", () => {
    const any = (of: Parameters<typeof runOnOptions>[1]) => runOnOptions(project, of).find((o) => o.value === "any");
    expect(any(all)?.note).toBe("Leaves out shuttle (only tasks you pick it for)");
    expect(any([engine, bridge])?.note).toBeUndefined();
  });

  it("opens the chooser on the list as it is, without the machines removed since", () => {
    expect(severalStart("except:gone,shuttle", all)).toEqual({
      mode: "except",
      only: [],
      except: ["shuttle"],
      removed: 1,
    });
    expect(severalStart("engine", all)).toMatchObject({ mode: "only", only: ["engine"], removed: 0 });
    expect(severalStart("any", all)).toMatchObject({ mode: "only", only: [], except: [] });
  });

  it("says what the ticks save, and what is in the way", () => {
    const options = runOnOptions(project, all, (id) =>
      id === "engine" ? { state: "ready", path: "~/app" } : { state: "not-set-up", path: null },
    );
    const rows = severalRows(options, "only");
    expect(rows.map((r) => [r.name, r.detail])).toEqual([
      ["engine", null],
      ["bridge", "Not set up"],
      ["shuttle", "Not set up"],
    ]);
    expect(severalRows(options, "except")[2]!.detail).toBe("Left out already: only takes tasks you pick it for");
    const choice = (mode: "only" | "except", ...ids: string[]) => severalChoice(mode, new Set(ids), rows);
    expect(choice("only", "engine", "bridge")).toEqual({
      value: only,
      line: "Runs on engine or bridge.",
      blocked: false,
    });
    expect(choice("only", "engine").value).toBe("engine");
    expect(choice("except", "shuttle")).toMatchObject({
      value: except,
      line: "Runs on any machine but shuttle. Ones you add later count too.",
      blocked: false,
    });
    expect(choice("only")).toMatchObject({ blocked: true, line: "Tick the machines to use." });
    expect(choice("only", "bridge", "shuttle").blocked).toBe(true);
    // An automation's waits until the project is set up on one, as it does with one machine picked alone.
    expect(severalChoice("only", new Set(["bridge", "shuttle"]), rows, true).blocked).toBe(false);
    expect(choice("except", "engine", "bridge", "shuttle").blocked).toBe(true);
  });

  it("can't save an epic's list of machines known not to have the project, though its menu sets nothing up", () => {
    const notSetUp = { reason: "not-set-up", detail: "App isn't set up on it" } as const;
    const rowsOf = (...args: [checkoutOf?: CheckoutOf, loading?: (id: string) => boolean, lacks?: string[]]) =>
      severalRows(
        runOnOptions(project, all, args[0], args[1], (id) => (args[2]?.includes(id) ? notSetUp : null), { epic: true }),
        "only",
      );
    const choice = (rows: ReturnType<typeof rowsOf>, ...ids: string[]) => severalChoice("only", new Set(ids), rows);
    // From the fleet's last word alone, before any machine's projects were read.
    const waits = rowsOf(undefined, undefined, ["bridge", "shuttle"]);
    expect(waits.map((r) => r.detail)).toEqual([null, "Not set up", "Not set up"]);
    expect(choice(waits, "bridge", "shuttle").blocked).toBe(true);
    expect(choice(waits, "engine", "bridge").blocked).toBe(false);
    // From the machines' projects, of one that is offline too: the board goes by its last word.
    const offline = [engine, { ...bridge, connection: "unreachable" as const }];
    const options = runOnOptions(project, offline, () => ({ state: "missing", path: null }), undefined, undefined, {
      epic: true,
    });
    expect(options.some((o) => o.needsSetUp)).toBe(false);
    expect(choice(severalRows(options, "only"), "engine", "bridge").blocked).toBe(true);
  });

  it("waits to save until a machine's projects are read, unless another it ticks has the project", () => {
    for (const epic of [true, false]) {
      const rows = severalRows(
        runOnOptions(
          project,
          all,
          (id) =>
            id === "engine"
              ? { state: "ready", path: "~/app" }
              : id === "bridge"
                ? { state: "not-set-up", path: null }
                : undefined,
          (id) => id === "shuttle",
          undefined,
          { epic },
        ),
        "only",
      );
      const choice = (...ids: string[]) => severalChoice("only", new Set(ids), rows);
      expect(rows.map((r) => r.detail)).toEqual([null, "Not set up", "Checking…"]);
      for (const ids of [["shuttle"], ["bridge", "shuttle"]]) {
        expect(choice(...ids)).toMatchObject({ blocked: true, line: expect.stringContaining("Checking") });
      }
      expect(choice("engine", "shuttle").blocked).toBe(false);
    }
  });
});

describe("the chip's words", () => {
  const held = (offline = false) =>
    ({
      state: "held",
      machineId: "engine",
      machineName: "engine",
      machine: engine,
      offline,
    }) as Extract<Placement, { state: "held" }>;

  it("says where the task is, and that a machine is offline", () => {
    expect(heldLabel(held())).toBe("On engine");
    expect(heldLabel(held(true))).toBe("engine · offline");
  });

  it("says where a task that hasn't started will run, or where it is going, with a short text for a phone", () => {
    const will = placementOf(task({ runOn: "engine" }), project, machines);
    expect(runOnChipText(will)).toEqual({ full: "Run on engine", short: "engine" });
    const here = placementOf(task(), project, machines);
    expect(runOnChipText(here)).toEqual({ full: "Run on", short: "Run on" });
  });

  it("says in the hover that the work goes to the machine and every change is made here", () => {
    expect(placementTitle(held())).toBe(
      "engine runs this task: its work goes there, and every change to it is made here.",
    );
    expect(placementTitle(held(true))).toContain("Its work waits for it; the task is still changed here.");
    expect(placementTitle({ state: "here" })).toBeNull();
  });

  it("says whether a held task has started there", () => {
    const at = (status: "backlog" | "planned" | "in_progress") => heldSinceText({ status }, held());
    expect(at("backlog")).toBe("Handed to engine, not started yet · stays there until it's pulled back or reassigned");
    expect(at("planned")).toBe(at("backlog"));
    expect(at("in_progress")).toBe(
      "Runs on engine since it started · stays there until it's pulled back or reassigned",
    );
  });

  it("names the folder the task works in where it runs, once it is known", () => {
    expect(withFolder("Held there.", held(), "~/Projects/aboard")).toBe(
      "Held there. Its folder there: ~/Projects/aboard.",
    );
    expect(withFolder("Runs here.", { state: "here" }, "/home/me/aboard")).toBe("Runs here. Folder: /home/me/aboard.");
    expect(withFolder("Held there.", held(), null)).toBe("Held there.");
    // Back from its machine, it runs here again: the folder is this board's.
    expect(withFolder("Runs here.", { state: "ran", machineName: "engine", prefix: "E" }, "/home/me/aboard")).toBe(
      "Runs here. Folder: /home/me/aboard.",
    );
  });
});

describe("choosing the machine", () => {
  it("is offered for a code task that hasn't started, in a project with a folder, once a machine is connected", () => {
    expect(canChooseRunOn(task(), project, machines)).toBe(true);
    expect(canChooseRunOn(task(), project, [])).toBe(false);
    expect(canChooseRunOn(task(), { workspaceRoot: null, runOn: null }, machines)).toBe(false);
    expect(canChooseRunOn(task({ kind: "epic" }), project, machines)).toBe(false);
    expect(canChooseRunOn(task({ manual: true }), project, machines)).toBe(false);
    expect(canChooseRunOn(task({ status: "review" }), project, machines)).toBe(false);
    // A machine that is away can be chosen too: the task waits for it.
    expect(canChooseRunOn(task(), project, [machine("old", "needs-update"), machine("gone", "revoked")])).toBe(true);
    expect(canChooseRunOn(task(), project, [studio])).toBe(true);
  });

  it("lists the project's default, no machine, any machine, then each machine, even one that can't be reached", () => {
    expect(runOnOptions({ ...project, runOn: "engine" }, machines)).toMatchObject([
      {
        value: null,
        label: "Project default",
        detail: "engine",
        disabled: false,
      },
      { value: "here", label: "No machine", disabled: false },
      { value: "any", label: "Any machine", disabled: false },
      { label: "Several machines…", detail: "Only some, or any but some", several: true },
      { value: "engine", detail: "Connected", disabled: false },
      { value: "studio", detail: "Can't be reached", disabled: false, group: "offline" },
    ]);
  });

  it("hands a Backlog or Planned task over when a session or Sail starts it", () => {
    expect(placementOf(task({ status: "backlog", runOn: "engine" }), project, machines)).toEqual({
      state: "will",
      machine: engine,
      source: "task",
    });
    expect(placementOf(task({ runOn: "engine" }), project, machines)).toMatchObject({ state: "will", machine: engine });
  });
});

describe("a task that started with no machine", () => {
  it("goes there, approved as it was read, only with a pick from a menu opened once it had started", () => {
    const opened = { placing: true, version: "text1.engine" };
    expect(runOnPick(opened, "studio", "text2.studio")).toEqual({
      runOn: "studio",
      handOver: true,
      approving: "text1.studio",
    });
    expect(runOnPick({ placing: true, version: null }, "studio", "text2.studio")).toEqual({
      runOn: "studio",
      handOver: true,
    });
    expect(runOnPick({ ...opened, placing: false }, "studio", "text1.engine")).toEqual({ runOn: "studio" });
  });

  it("can be put on one from the panel, in In Progress and Review only, and not while a machine holds it", () => {
    for (const status of ["in_progress", "review"] as const) {
      expect(canPlaceNow(task({ status }), project, machines)).toBe(true);
      // The hand-off window's pick is only saved, which would do nothing for it.
      expect(canChooseRunOn(task({ status }), project, machines)).toBe(false);
      expect(canPlaceNow(task({ status, hold: hold() }), project, machines)).toBe(false);
      expect(canPlaceNow(task({ status, kind: "epic" }), project, machines)).toBe(false);
      expect(canPlaceNow(task({ status, manual: true }), project, machines)).toBe(false);
    }
    for (const status of ["backlog", "planned", "done"] as const) {
      expect(canPlaceNow(task({ status }), project, machines)).toBe(false);
    }
    expect(canPlaceNow(task({ status: "in_progress" }), project, [])).toBe(false);
    expect(canPlaceNow(task({ status: "in_progress" }), { workspaceRoot: null, runOn: null }, machines)).toBe(false);
  });

  it("offers machines alone, and says why one can't have it now", () => {
    const fleet = ["ready", "bare", "busy", "signedOut"].map((id) => machine(id));
    const checkoutOf: CheckoutOf = (id) =>
      id === "bare" ? { state: "not-set-up", path: null } : { state: "ready", path: "~/app" };
    const waits = { busy: "not-taking-work", signedOut: "signed-out" } as const;
    const waitOf = (id: string) =>
      id in waits ? { reason: waits[id as keyof typeof waits], detail: "Not used here" } : null;
    const options = placeOptions(project, [...fleet, studio], checkoutOf, () => false, waitOf);
    expect(options.map((o) => [o.value, o.disabled, o.needsSetUp])).toEqual([
      ["ready", false, false],
      ["bare", true, false],
      ["busy", true, false],
      // It only can't start an agent there: the server puts the task on it.
      ["signedOut", false, false],
      ["studio", true, false],
    ]);
    expect(options.map((o) => o.detail)).toMatchObject({
      0: "~/app",
      1: "Not set up",
      2: "Takes no new work",
      3: "No agent signed in · no agent starts there yet",
      4: "Can't be reached",
    });
  });

  it("says that the task goes there now, and where it ran before", () => {
    const ranOn = { machineId: "engine", machineName: "engine", prefix: "E" };
    const started = task({ status: "in_progress" });
    expect(placeNowTitle(placementOf(started, project, machines))).toBe(
      "Started, but on no machine. Pick one and the task goes there now.",
    );
    expect(placeNowTitle(placementOf({ ...started, ranOn }, project, machines))).toContain("It ran on engine before.");
  });
});

describe("runOnOptions with each machine's checkout", () => {
  const box = machine("box");
  const nas = machine("nas", "unreachable");
  const all = [engine, machine("studio"), box, nas];
  const checkouts: CheckoutOf = (id) =>
    ({
      engine: { state: "ready", path: "~/code/app" },
      studio: { state: "not-set-up", path: null },
      nas: { state: "ready", path: "~/src/app" },
    })[id] as ReturnType<CheckoutOf>;

  it("shows the folder where the project is set up, and Set up where it isn't", () => {
    expect(runOnOptions(project, all, checkouts).slice(4)).toMatchObject([
      { value: "engine", detail: "~/code/app", group: "ready", needsSetUp: false, disabled: false },
      // code-web-astra R5: under Needs setting up, the row says only what to do.
      { value: "studio", detail: "Set up…", group: "set-up", needsSetUp: true, disabled: false },
      // An older runner, or one not heard from yet, can't say: it can be chosen as it is.
      { value: "box", detail: "Connected", group: "ready", needsSetUp: false, state: { state: "unknown" } },
      // The task waits for it, so a machine that is away can be chosen too.
      { value: "nas", detail: "Can't be reached", group: "offline", needsSetUp: false, disabled: false },
    ]);
  });

  it("holds a machine back while its projects are still being read", () => {
    const [, , , option] = runOnOptions(
      project,
      [engine],
      () => undefined,
      (id) => id === "engine",
    );
    expect(option).toMatchObject({ detail: "Checking…", disabled: true, needsSetUp: false });
    // Once read, an older runner that can't say is a choice like any other.
    const [, , , known] = runOnOptions(
      project,
      [engine],
      () => undefined,
      () => false,
    );
    expect(known).toMatchObject({ detail: "Connected", disabled: false });
  });

  it("asks for Set up again when the chosen folder is gone", () => {
    const [, , , option] = runOnOptions(project, [engine], () => ({ state: "missing", path: "~/old/app" }));
    expect(option).toMatchObject({
      detail: "~/old/app isn't there any more · Set up…",
      group: "set-up",
      needsSetUp: true,
      state: { state: "not-set-up", folder: "~/old/app" },
    });
  });

  it("groups the machines under Ready, Needs setting up and Can't be reached, leaving out empty groups", () => {
    const groups = runOnGroups(runOnOptions(project, all, checkouts));
    expect(groups.map((g) => [g.label, g.options.map((o) => o.value)])).toEqual([
      [null, [null, "here", "any", "several"]],
      ["Ready", ["engine", "box"]],
      ["Needs setting up", ["studio"]],
      ["Can't be reached", ["nas"]],
    ]);
    expect(runOnGroups(runOnOptions(project, [engine], checkouts)).map((g) => g.label)).toEqual([null, "Ready"]);
  });
});

describe("a machine that can't open CLI sessions", () => {
  it("stays a choice, saying so, since its runs and threads still work", () => {
    const noTmux = {
      ...engine,
      readiness: [{ id: "tmux", group: "cli" as const, state: "missing" as const, detail: null, fix: null }],
    };
    expect(runOnOptions(project, [noTmux])[3]).toMatchObject({
      value: "engine",
      detail: "Connected · no CLI sessions until it's fixed",
      disabled: false,
    });
  });
});

describe("reassigning a held task", () => {
  const held = (status: "in_progress" | "done" = "in_progress") => ({ status, hold: hold() });
  const laptop = machine("laptop");
  const box = machine("box");

  it("offers every other machine, and says why one can't have it", () => {
    const checkouts: CheckoutOf = (id) =>
      id === "laptop" ? { state: "ready", path: "~/app" } : { state: "missing", path: "~/old" };
    expect(reassignOptions(held(), project, [engine, laptop, box, studio], checkouts)).toEqual([
      { machineId: "laptop", name: "laptop", disabledReason: null },
      { machineId: "box", name: "box", disabledReason: "~/old isn't there any more" },
      { machineId: "studio", name: "studio", disabledReason: "Can't be reached" },
    ]);
    expect(reassignOptions(held("done"), project, [engine, laptop])).toEqual([]);
    expect(reassignOptions({ status: "in_progress", hold: null }, project, [engine, laptop])).toEqual([]);
  });

  it("says what happens to the old machine's work, whether it is there or not", () => {
    const placement = (connection: Machine["connection"]) =>
      placementOf(task({ status: "in_progress", hold: hold() }), project, [machine("engine", connection)]) as Extract<
        Placement,
        { state: "held" }
      >;
    expect(reassignText(placement("connected"), "laptop")).toContain(
      "engine stops its agent and pushes its work first.",
    );
    expect(reassignText(placement("unreachable"), "laptop")).toContain("Once engine is back, its agent is stopped");
  });

  it("knows a machine the board gave up as disconnected", () => {
    const gone = { ...hold(), disconnectedAt: "2026-12-14T10:00:00.000Z" };
    expect(placementOf(task({ status: "in_progress", hold: gone }), project, [studio])).toMatchObject({
      disconnected: true,
    });
  });
});

describe("machineNumberParts", () => {
  const heldBy = (machineId: string) =>
    ({
      state: "held",
      machineId,
      machineName: machineId,
      machine: machines.find((m) => m.id === machineId),
      offline: false,
    }) as const;

  it("keeps a machine-made number whole, without the same letter twice", () => {
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("engine"))).toEqual({ letter: "", rest: "#E7" });
    expect(machineNumberParts({ number: 7, numberPrefix: "E" }, heldBy("studio"))).toEqual({
      letter: "S",
      rest: "#E7",
    });
  });
});

describe("sessionMachine", () => {
  it("is the machine holding the task, or the one a task is handed to at launch", () => {
    expect(sessionMachine({ state: "will", machine: engine })).toEqual({
      machineId: "engine",
      machineName: "engine",
    });
    expect(
      sessionMachine({
        state: "held",
        machineId: "studio",
        machineName: "studio",
        machine: studio,
        offline: true,
      }),
    ).toEqual({ machineId: "studio", machineName: "studio" });
  });

  it("is null for a task that runs here", () => {
    expect(sessionMachine({ state: "here" })).toBeNull();
  });

  it("is the machine the board would pick now for a task on Any machine, and none when it finds none", () => {
    const any = { state: "any", source: "project", runOn: "any" } as const;
    const pick = { machineId: "engine", name: "engine", reason: "the most free slots", runnersUp: [] };
    expect(sessionMachine(any, pick)).toEqual({ machineId: "engine", machineName: "engine" });
    expect(sessionMachine(any, { machineId: null, reason: "engine is offline", skipped: [] })).toBeNull();
    expect(sessionMachine(any, undefined)).toBeNull();
  });
});

describe("stripShowsMachine", () => {
  it("shows the machine while the task can be pointed elsewhere, or once a machine holds it", () => {
    expect(stripShowsMachine({ state: "here" }, true)).toBe(true);
    expect(stripShowsMachine({ state: "here" }, false)).toBe(false);
    const held = {
      state: "held",
      machineId: "e",
      machineName: "engine",
      machine: undefined,
      offline: false,
    } as const;
    expect(stripShowsMachine(held, false)).toBe(true);
  });
});

describe("Set up from the menu", () => {
  it("keeps only a reason of its own beside the button", () => {
    expect(setUpReason("Set up…")).toBeNull();
    expect(setUpReason("~/old/app isn't there any more · Set up…")).toBe("~/old/app isn't there any more");
  });

  it("tells still asking, couldn't ask and nothing there apart", () => {
    expect(setUpProblem({ data: undefined, error: null }, "engine", "Shop")).toEqual({ error: null, missing: null });
    expect(setUpProblem({ data: undefined, error: new Error("Timed out") }, "engine", "Shop")).toEqual({
      error: "Timed out",
      missing: null,
    });
    // A failed Try again keeps the data from before it.
    expect(setUpProblem({ data: { blocked: null }, error: new Error("Timed out") }, "engine", "Shop")).toEqual({
      error: "Timed out",
      missing: null,
    });
    const blocked = { data: { blocked: "Update it first" }, error: null };
    expect(setUpProblem(blocked, "engine", "Shop").missing).toBe("Update it first");
    expect(setUpProblem({ data: { blocked: null }, error: null }, "engine", "Shop").missing).toContain("Shop");
  });
});

describe("pickOutcome", () => {
  const ready = { value: "engine", needsSetUp: false };
  const bare = { value: "studio", needsSetUp: true };

  it("opens Set up for the current machine when it needs it, and drops a choice waiting for a clone", () => {
    expect(pickOutcome(bare, "studio")).toEqual({ forget: true, next: "set-up" });
  });

  it("only drops the waiting choice when the current machine is ready", () => {
    expect(pickOutcome(ready, "engine")).toEqual({ forget: true, next: "current" });
  });

  it("saves another machine that is ready, over the waiting choice", () => {
    expect(pickOutcome(ready, "studio")).toEqual({ forget: true, next: "save" });
    expect(pickOutcome(ready, null)).toEqual({ forget: true, next: "save" });
  });

  it("keeps the waiting choice while another machine is set up, so Cancel changes nothing", () => {
    expect(pickOutcome(bare, "engine")).toEqual({ forget: false, next: "set-up" });
  });
});

describe("pendingCloneOutcome", () => {
  const clone = (state: "running" | "failed") => ({ state, path: "~/app", progress: null, error: null });
  const notSetUp = { state: "not-set-up" as const, clone: null };

  it("waits for the view, and while the clone runs", () => {
    expect(pendingCloneOutcome(undefined, false)).toBe("wait");
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("running") }, true)).toBe("wait");
  });

  it("saves once the folder is ready and the clone has gone", () => {
    expect(pendingCloneOutcome({ state: "ready", clone: null }, true)).toBe("save");
    // A clone so quick the watch never saw it running.
    expect(pendingCloneOutcome({ state: "ready", clone: null }, false)).toBe("save");
  });

  it("drops the choice once the clone it watched failed or was cancelled", () => {
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, true)).toBe("drop");
    expect(pendingCloneOutcome(notSetUp, true)).toBe("drop");
  });

  it("ignores what the view showed before this clone started", () => {
    // An earlier try's failure, kept until dismissed, and the view from before the new clone began.
    expect(pendingCloneOutcome({ state: "not-set-up", clone: clone("failed") }, false)).toBe("wait");
    expect(pendingCloneOutcome(notSetUp, false)).toBe("wait");
  });
});

describe("withoutPlace", () => {
  const taskChoice = (taskId: string, machineId: string) => ({
    projectId: "p1",
    machineId,
    target: { kind: "task" as const, taskId },
  });
  const projectChoice = (projectId: string) => ({
    projectId,
    machineId: "studio",
    target: { kind: "project" as const },
  });

  it("drops the waiting choice for the task a later choice is made for, and nothing else", () => {
    const waiting = [taskChoice("t1", "studio"), taskChoice("t2", "studio"), projectChoice("p1")];
    // The user picks This machine for t1 while its clone on studio still runs.
    expect(withoutPlace(waiting, { projectId: "p1", target: { kind: "task", taskId: "t1" } })).toEqual([
      taskChoice("t2", "studio"),
      projectChoice("p1"),
    ]);
  });

  it("drops the waiting choice for a project's Runs on, not its tasks' or another project's", () => {
    const waiting = [taskChoice("t1", "studio"), projectChoice("p1"), projectChoice("p2")];
    expect(withoutPlace(waiting, { projectId: "p1", target: { kind: "project" } })).toEqual([
      taskChoice("t1", "studio"),
      projectChoice("p2"),
    ]);
  });
});

describe("moving a started task for a session that writes code (#234)", () => {
  const started = task({ status: "in_progress" as never });
  const held = task({
    status: "in_progress" as never,
    hold: { machineId: "engine", machineName: "engine" } as TaskHold,
  });

  it("offers the move only to a session that writes code on a started task, with a machine to go to", () => {
    expect(canMoveForSession(started, project, machines, true)).toBe(true);
    expect(canMoveForSession(started, project, machines, false)).toBe(false);
    expect(canMoveForSession(task(), project, machines, true)).toBe(false);
    expect(canMoveForSession(started, { workspaceRoot: null, runOn: null }, machines, true)).toBe(false);
    expect(canMoveForSession(started, project, [], true)).toBe(false);
  });

  it("lists the machines, saying which has the code and which move it", () => {
    const options = moveOptions(held, "#7", project, machines);
    expect(options.map((o) => [o.value, o.detail, o.disabled])).toEqual([
      ["engine", "Has #7's code now", false],
      ["studio", "Can't be reached", true],
    ]);
    // No project default: a started task only moves to a machine the user names.
    expect(options.some((o) => o.value === null)).toBe(false);
    const unheld = moveOptions(started, "#7", project, machines);
    expect(unheld.find((o) => o.value === "engine")?.detail).toBe("Connected · moves #7 here");
  });

  it("doesn't offer a machine the project isn't set up on", () => {
    const checkoutOf: CheckoutOf = () => ({ state: "not-set-up", path: null });
    const option = moveOptions(started, "#7", project, [engine], checkoutOf).find((o) => o.value === "engine");
    expect(option).toMatchObject({ disabled: true, needsSetUp: false });
    expect(option?.detail).not.toContain("Set up…");
  });

  const check = (patch: Partial<MoveCheck> = {}): MoveCheck => ({
    from: { machineId: "engine", name: "engine" },
    to: { machineId: null, name: "this machine" },
    branch: "aboard/7-abc",
    refusal: null,
    ...patch,
  });

  it("says the board is checking, and holds the launch meanwhile", () => {
    const status = moveStatus({ data: undefined, pending: true, error: null }, "session", "#7", "engine");
    expect(status).toMatchObject({ level: "checking", headline: "Checking engine…" });
    expect(moveBlocker(status)).toContain("Checking engine…");
  });

  it("warns of the move, from or to this machine and between machines", () => {
    expect(moveStatus({ data: check(), pending: false, error: null }, "session", "#7", "engine")).toEqual({
      level: "warning",
      headline: "This moves #7 back to this machine first.",
      detail:
        "engine's work is pushed; this machine fetches it, and the session runs here and carries on from aboard/7-abc.",
    });
    const toEngine = check({
      from: { machineId: null, name: "this machine" },
      to: { machineId: "engine", name: "engine" },
    });
    expect(moveStatus({ data: toEngine, pending: false, error: null }, "t3", "#7", "This machine").headline).toBe(
      "This moves #7 to engine first.",
    );
    const between = check({ to: { machineId: "devbox", name: "devbox" }, branch: null });
    const status = moveStatus({ data: between, pending: false, error: null }, "t3", "#7", "engine");
    expect(status).toMatchObject({
      level: "warning",
      headline: "This moves #7 from engine to devbox first.",
      detail: "engine's work is pushed; the thread runs on devbox.",
    });
    expect(moveBlocker(status)).toBeNull();
  });

  it("refuses with the server's words, offering to take the task back when its machine can't be reached", () => {
    const refusal = {
      reason: "offline" as const,
      headline: "engine can't be reached, so its work can't be checked.",
      detail: "Take #7 back without it, or wait until it's back.",
    };
    const status = moveStatus({ data: check({ refusal }), pending: false, error: null }, "session", "#7", "engine");
    expect(status).toMatchObject({ level: "error", headline: refusal.headline, takeBack: { machineName: "engine" } });
    expect(moveBlocker(status)).toBe(`${refusal.headline} ${refusal.detail}`);
    const unpushed = {
      reason: "unpushed" as const,
      headline: "2 commits on engine aren't pushed.",
      detail: "Push it.",
    };
    expect(
      moveStatus({ data: check({ refusal: unpushed }), pending: false, error: null }, "session", "#7", "engine")
        .takeBack,
    ).toBeUndefined();
  });

  it("says the session carries on from the task's branch only while the workspace starts there", () => {
    const between = check({ to: { machineId: "devbox", name: "devbox" } });
    const line = (startsFrom: string | null) =>
      moveStatus({ data: between, pending: false, error: null }, "session", "#7", "engine", startsFrom).detail;
    expect(line("origin/aboard/7-abc")).toBe(
      "engine's work is pushed; the session runs on devbox and carries on from aboard/7-abc.",
    );
    expect(line("origin/main")).toBe("engine's work is pushed; the session runs on devbox, starting from origin/main.");
    expect(line(null)).toBe("engine's work is pushed; the session runs on devbox.");
  });

  it("starts a moved session from the task's open branch, else any it names", () => {
    expect(
      moveStartBranch([
        { name: "old", inactive: true },
        { name: "aboard/7-abc", inactive: false },
      ]),
    ).toBe("aboard/7-abc");
    expect(moveStartBranch([{ name: "old", inactive: true }])).toBe("old");
    expect(moveStartBranch([])).toBeNull();
    expect(moveStartBranch(undefined)).toBeNull();
  });

  it("adds the branch the move check found to the options, from origin, when the links don't name it", () => {
    const session = withMoveSessionBranch({ branches: ["origin/main"], taskBranches: [] } as never, "aboard/7-session");
    expect(session?.branches).toEqual(["origin/aboard/7-session", "origin/main"]);
    expect(session?.taskBranches).toMatchObject([{ name: "aboard/7-session", worktreePath: null }]);
    const known = { branches: ["origin/aboard/7-pr"], taskBranches: [{ name: "aboard/7-pr" }] } as never;
    expect(withMoveSessionBranch(known, "aboard/7-pr")).toMatchObject({ branches: ["origin/aboard/7-pr"] });
    expect(withMoveSessionBranch(known, null)).toBe(known);
    const t3 = withMoveT3Branch({ refs: [], taskBranches: [] } as never, "aboard/7-session");
    expect(t3?.refs).toEqual([
      { name: "origin/aboard/7-session", isRemote: true, current: false, isDefault: false, worktreePath: null },
    ]);
  });
});

describe("the machine a cloud board's task needs", () => {
  const cloudProject = {
    id: "p1",
    title: "App",
    workspaceRoot: null,
    repository: "github.com/acme/app",
    runOn: null as string | null,
  };
  const full = (over: Partial<Machine>): Machine =>
    ({
      id: "bridge",
      name: "bridge",
      prefix: "B",
      connection: "connected",
      lastSeenAt: null,
      logins: [],
      pushes: null,
      t3: null,
      os: null,
      readiness: null,
      ssh: null,
      version: null,
      note: null,
      runsSail: true,
      projectsSetUp: null,
      ...over,
    }) as Machine;
  const bridge = full({ note: "strong GPU" });
  const away = full({ id: "engine", name: "engine", prefix: "E", connection: "unreachable" });
  const fleet = [bridge, away];
  const need = (patch = {}, on = cloudProject, list: Machine[] = fleet) => machineNeed(task(patch), on, list);

  it("offers a stuck PR's task nobody holds to the machines that can take it, its own first", () => {
    const stuck = (kind: "pr_conflict" | "pr_checks_failing" | "review_failed") => ({
      ...task({ status: "review" }),
      attention: [{ kind, severity: "warning" as const, message: "", key: "k", fingerprint: "f" }],
    });
    const attic = full({ id: "attic", name: "attic", prefix: "A" });
    const offer = (t = stuck("pr_conflict"), on = cloudProject) =>
      stuckPrHandOver(t, on, [bridge, away, attic])?.map((m) => m.name) ?? null;
    expect(offer()).toEqual(["bridge", "attic"]);
    expect(offer(stuck("pr_checks_failing"), { ...cloudProject, runOn: "attic" })).toEqual(["attic", "bridge"]);
    // Nothing a machine would fix, or a task a machine has already.
    expect(offer(stuck("review_failed"))).toBeNull();
    expect(
      offer({ ...stuck("pr_conflict"), hold: { machineId: "bridge", machineName: "bridge", since: "" } }),
    ).toBeNull();
    expect(stuckPrHandOver(stuck("pr_conflict"), cloudProject, [away])).toBeNull();
  });

  it("asks for one while the task and its project have none", () => {
    expect(need()).toMatchObject({ kind: "choose", title: "Choose a machine" });
    expect(need({ runOn: "here" }, { ...cloudProject, runOn: "bridge" })).toMatchObject({ kind: "choose" });
    expect(need({}, cloudProject, [])?.detail).toBe("No machine is connected yet");
  });

  it("waits for a machine that can't take it, and says why", () => {
    expect(need({ runOn: "engine" })).toMatchObject({ kind: "waiting", title: "Waiting for engine" });
    expect(need({ runOn: "engine" })?.detail).toContain("engine is offline");
    expect(need({}, { ...cloudProject, runOn: "engine" })).toMatchObject({ kind: "waiting" });
    expect(need({ runOn: "engine" })?.detail).toBe("engine is offline.");
    const gate = { origin: null, approval: null, needed: true, version: "a.b" };
    expect(need({ runOn: "engine", gate })?.detail).toContain("It also needs your approval.");
    const bare = full({ projectsSetUp: [] });
    expect(need({ runOn: "bridge" }, cloudProject, [bare])?.detail).toContain("App isn't set up on bridge");
  });

  it("needs nothing once its machine is ready, before it is planned, or once it started", () => {
    expect(need({ runOn: "bridge" })).toBeNull();
    expect(need({ status: "backlog" })).toBeNull();
    expect(need({ status: "in_progress", hold: hold() })).toBeNull();
    expect(need({}, { ...cloudProject, repository: null as unknown as string })).toBeNull();
  });

  it("says so on the chip", () => {
    const set = placementOf(task({ runOn: "engine" }), cloudProject, fleet);
    expect(runOnChipText(set, true).full).toBe("Waiting for engine");
    expect(runOnChipText(set).full).toBe("Run on engine");
    expect(runOnChipText(placementOf(task(), cloudProject, fleet)).full).toBe("Run on");
    expect(placementTitle(set)).toContain("you can choose another machine");
  });

  it("sends a Planned task with a session too", () => {
    const set = placementOf(task({ runOn: "bridge" }), cloudProject, fleet);
    expect(sessionMachine(set)).toEqual({ machineId: "bridge", machineName: "bridge" });
  });

  it("lists each machine's status and note, and lets one that is away be chosen", () => {
    const waitOf = (id: string) => machineWait(id === "bridge" ? bridge : away, null);
    const option = (id: string) =>
      runOnOptions(cloudProject, fleet, undefined, undefined, waitOf).find((o) => o.value === id);
    expect(option("bridge")).toMatchObject({ detail: "Connected", note: "strong GPU", disabled: false });
    expect(option("engine")).toMatchObject({
      detail: "Offline · tasks wait for it",
      disabled: false,
      group: "offline",
    });
    expect(option("engine")).not.toHaveProperty("note");
    const signedOut = () => ({ reason: "signed-out" as const, detail: "No agent is signed in on bridge" });
    const options = runOnOptions(cloudProject, [bridge], undefined, undefined, signedOut);
    expect(options.find((o) => o.value === "bridge")).toMatchObject({ group: "waiting", disabled: false });
    expect(runOnGroups(options).map((g) => g.label)).toEqual([null, "Can't start tasks now"]);
    expect(canChooseRunOn(task(), cloudProject, [away])).toBe(true);
    // A move takes the machine now, so there it must be reachable.
    const held = { hold: hold("bridge") };
    const moves = moveOptions(held, "#4", cloudProject, fleet, undefined, undefined);
    expect(moves.find((o) => o.value === "engine")?.disabled).toBe(true);
  });

  it("steps a machine's limit within what Sail takes", () => {
    expect(stepLimit(2, 1)).toBe(3);
    expect(stepLimit(1, -1)).toBe(1);
    expect(stepLimit(MACHINE_LIMIT_MAX, 1)).toBe(MACHINE_LIMIT_MAX);
    expect(SailLimits.shape.maxConcurrent.safeParse(MACHINE_LIMIT_MAX).success).toBe(true);
    expect(SailLimits.shape.maxConcurrent.safeParse(MACHINE_LIMIT_MAX + 1).success).toBe(false);
  });
});

describe("for a project known by its repository", () => {
  const cloudProject = { workspaceRoot: null, repository: "github.com/acme/app", runOn: null };

  it("offers the machines for a project known by its repository alone", () => {
    expect(canChooseRunOn(task(), cloudProject, machines)).toBe(true);
    expect(canChooseRunOn(task(), { ...cloudProject, repository: null }, machines)).toBe(false);
    expect(canMoveForSession(task({ status: "in_progress" }), cloudProject, machines, true)).toBe(true);
  });

  it("never says a task runs where the board is", () => {
    const options = runOnOptions(cloudProject, machines, undefined, undefined);
    expect(options.map((o) => `${o.label} ${o.detail}`).join()).not.toContain("his machine");
    expect(options.map((o) => o.label)).toContain("No machine");
    expect(runOnChipText({ state: "here" }).full).toBe("Run on");
  });

  it("moves a session between machines only", () => {
    const held = { hold: hold() };
    expect(moveOptions(held, "#4", cloudProject, machines).map((o) => o.value)).toEqual(["engine", "studio"]);
  });
});

describe("offlineCallout", () => {
  const held = {
    state: "held",
    machineId: "m1",
    machineName: "engine",
    machine: { id: "m1", name: "engine" },
    offline: true,
    disconnected: true,
  } as unknown as Extract<Placement, { state: "held" }>;

  it("offers Try now, and says how to go on without the machine", () => {
    expect(offlineCallout(held, { archived: false })).toEqual({
      text: "Its agent carries on there. To go on without it, reassign the task or take it back above.",
      retry: true,
    });
  });

  // code-web-astra r2 R5: an archived board refuses the check and every reassignment, so neither is offered.
  it("offers neither on an archived board", () => {
    expect(offlineCallout(held, { archived: true })).toEqual({ text: "Its agent carries on there.", retry: false });
  });
});

describe("a task waiting for the machine it moved from (fleet.md#the-start-lease)", () => {
  const until = new Date(2026, 11, 20, 10, 42).toISOString();
  const at = new Date(until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const laptop: TaskHold = { machineId: "m2", machineName: "laptop", since: until };
  const before = Date.parse(until) - 60_000;

  it("says where it is going, and until when it waits", () => {
    expect(movingText({ hold: laptop, moving: { fromName: "engine", until } }, before)).toBe(
      `Moving to laptop when engine answers, or at ${at}`,
    );
    expect(movingText({ hold: null, moving: { fromName: "engine", until } }, before)).toBe(
      `Waiting for engine to let it go, or until ${at}`,
    );
  });

  it("says nothing once that time has passed, or with nothing to wait for", () => {
    expect(movingText({ hold: laptop, moving: { fromName: "engine", until } }, Date.parse(until))).toBeNull();
    expect(movingText({ hold: laptop, moving: null }, before)).toBeNull();
    expect(movingText({ hold: laptop }, before)).toBeNull();
  });
});
