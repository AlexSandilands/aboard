import type { Machine, MachineProviders, ProviderBoardAccess, ProviderPlaces } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  added,
  agentOf,
  cantSay,
  lackingWords,
  machineWords,
  nothingElse,
  outOfReach,
  switchedOn,
  toConnect,
} from "./connectAgents.logic";
import type { Standing } from "./providersPage.logic";

const machine = (name: string, over: Partial<Machine> = {}): Machine =>
  ({ id: name, instanceId: `i-${name}`, name, connection: "connected", thisComputer: false, ...over }) as Machine;

const at = (name: string, state: ProviderBoardAccess["state"] | null, over: Partial<Standing> = {}): Standing => ({
  machine: machine(name),
  tone: "success",
  line: "Signed in",
  version: "v2.1.30",
  ready: true,
  note: null,
  signIn: null,
  blocked: null,
  cliPath: "",
  access: state && {
    provider: "claude-code",
    state,
    name: null,
    error: state === "failed" ? "no" : null,
    command: null,
    nameUnchecked: false,
    attention: null,
    quiet: false,
  },
  ...over,
});
const NOT_THERE = { tone: "muted", line: "Not installed", version: null, ready: false } as const;

const report = (name: string, movedTo?: ProviderPlaces | null): MachineProviders =>
  ({
    machine: { id: name },
    report: {
      providers: {
        ok: true,
        readAt: "",
        value: { providers: [{ id: "claude-code", ...(movedTo === undefined ? {} : { movedTo }) }] },
      },
    },
  }) as unknown as MachineProviders;

const upToDate = () => false;

describe("how an agent stands", () => {
  const stands = (list: Standing[], on = true) => {
    const { state, line } = agentOf("claude-code", list, on);
    return [state, line.text];
  };

  it("is absent only once every machine said so", () => {
    expect(stands([at("desk", "absent", NOT_THERE)])).toEqual(["absent", "Not installed"]);
    const offline = at("laptop", "absent", { ...NOT_THERE, line: "Offline" });
    expect(stands([at("desk", "absent", NOT_THERE), offline])).toEqual(["waiting", "Offline"]);
    expect(stands([])).toEqual(["waiting", "No machine yet"]);
  });

  it("is found while it's off, even where the board is in its config already", () => {
    expect(stands([at("desk", "connected")], false)).toEqual(["found", "Signed in · v2.1.30"]);
    expect(stands([at("desk", "not-connected"), at("laptop", "absent", NOT_THERE)], false)).toEqual([
      "found",
      "On desk",
    ]);
  });

  it("counts the machines it is connected on, of those that have it", () => {
    expect(stands([at("desk", "connected"), at("laptop", "absent", NOT_THERE)])).toEqual([
      "connected",
      "Connected to the board",
    ]);
    expect(stands([at("desk", "connected"), at("laptop", "failed")])).toEqual([
      "connected",
      "Connected on 1 of 2 machines",
    ]);
    expect(stands([at("desk", "connected"), at("laptop", "connecting")])).toEqual(["connecting", "Connecting…"]);
  });

  it("says where connecting failed, and how to sign in", () => {
    const failed = at("desk", "failed", { signIn: "claude auth login" });
    expect(agentOf("claude-code", [failed], true)).toMatchObject({
      state: "found",
      line: { tone: "danger", text: "Couldn't connect" },
      error: { machine: "desk", said: "no" },
      signIn: { machine: { name: "desk" }, command: "claude auth login" },
    });
  });
});

describe("what connecting adds", () => {
  const PLACES = { config: "~/.claude.json", skills: "~/.claude/skills" };
  const adds = (
    list: Standing[],
    reports: MachineProviders[],
    on = false,
    needsUpdate: (id: string) => boolean = () => false,
  ) =>
    added("claude-code", list, on, { reports, needsUpdate }).map(({ machines, has, address, skills }) => ({
      on: machines.map((m) => m.name),
      has,
      address,
      skills,
    }));

  it("puts the machines with the files in the same places together", () => {
    const moved = { config: "~/work/.claude.json", skills: "~/work/skills" };
    const list = [at("desk", "not-connected"), at("laptop", "not-connected"), at("work", "failed")];
    expect(adds(list, [report("desk", null), report("laptop", null), report("work", moved)])).toEqual([
      { on: ["desk", "laptop"], has: true, address: { path: PLACES.config }, skills: { path: PLACES.skills } },
      { on: ["work"], has: true, address: { path: moved.config }, skills: { path: moved.skills } },
    ]);
  });

  it("names no path the machine hasn't confirmed", () => {
    expect(adds([at("old", "not-connected")], [report("old")])).toEqual([
      { on: ["old"], has: true, address: { path: null }, skills: { path: null } },
    ]);
  });

  it("leaves out what is there already, or can't be put there", () => {
    const reports = [report("desk", null)];
    const skills = { path: PLACES.skills };
    expect(adds([at("desk", "connected")], reports)).toEqual([{ on: ["desk"], has: true, address: null, skills }]);
    expect(adds([at("desk", "not-connected")], reports, false, () => true)).toEqual([
      { on: ["desk"], has: true, address: null, skills },
    ]);
    expect(adds([at("desk", "connected")], reports, true)).toEqual([]);
    expect(adds([at("desk", "failed")], reports, true)).toEqual([
      { on: ["desk"], has: true, address: { path: PLACES.config }, skills: null },
    ]);
  });

  it("names every machine that gets the skills, the app on it or not", () => {
    const list = [at("laptop", "absent", NOT_THERE), at("desk", "not-connected")];
    const skills = { path: PLACES.skills };
    expect(adds(list, [report("desk", null), report("laptop", null)])).toEqual([
      { on: ["desk"], has: true, address: { path: PLACES.config }, skills },
      { on: ["laptop"], has: false, address: null, skills },
    ]);
    // Once it is on they have been sent, so connecting it again where it failed writes nothing on the other.
    expect(adds([at("desk", "failed"), at("laptop", "absent", NOT_THERE)], [], true).map((a) => a.on)).toEqual([
      ["desk"],
    ]);
  });

  it("names a machine that hasn't said what it has, or is away", () => {
    const skills = { path: null };
    // Cortex may know more of it by then, and puts the address in as soon as the app is there.
    const address = { path: null };
    const silent = at("desk", "absent", { ...NOT_THERE, line: "Checking…" });
    const away = at("laptop", null, { ...NOT_THERE, line: "Offline" });
    expect(adds([silent, away], [])).toEqual([{ on: ["desk", "laptop"], has: null, address, skills }]);
    expect(adds([silent, away], [], true)).toEqual([]);
    expect([true, false, null].map((has) => lackingWords({ has }))).toEqual([
      "",
      ", where it isn't installed",
      ", where it may not be installed",
    ]);
  });

  it("can't be said while the machines or what they have couldn't be read, which isn't having no machine", () => {
    const read = { data: [], error: null };
    const waiting = { data: undefined, error: null };
    const failed = { data: undefined, error: { message: "Couldn't reach the server" } };
    const said = { text: "Couldn't reach the server", failed: true };
    expect(cantSay(read, read)).toBeNull();
    expect(cantSay(failed, read)).toEqual(said);
    expect(cantSay(read, failed)).toEqual(said);
    // Read before, and failed since.
    expect(cantSay({ ...failed, data: [] }, read)).toEqual(said);
    expect(cantSay(read, waiting)).toEqual({ text: "Asking the machines…", failed: false });
    expect(cantSay(waiting, read)).toMatchObject({ failed: false });
  });

  it("adds nothing for T3 Code", () => {
    expect(added("t3-code", [at("desk", null)], false, { reports: [], needsUpdate: upToDate })).toEqual([]);
  });

  it("calls the computer the board is on, and the app's own, this computer", () => {
    const desk = machine("desk", { thisComputer: true });
    const laptop = machine("laptop");
    expect(machineWords([desk, laptop], null)).toBe("this computer and laptop");
    expect(machineWords([laptop], laptop.instanceId)).toBe("this computer");
    const one = { id: "claude-code", machines: [desk], has: true, address: null, skills: null } as const;
    expect(nothingElse([{ ...one, machines: [desk] }], null)).toBe("Nothing else on this computer changes.");
    expect(nothingElse([{ ...one, machines: [desk, laptop] }], null)).toBe("Nothing else on those machines changes.");
  });
});

it("switches several on, and keeps what they had", () => {
  const codex = { id: "codex", enabled: false, cliPath: "/opt/codex" } as const;
  expect(switchedOn([codex], ["claude-code", "codex"])).toEqual([
    { ...codex, enabled: true },
    { id: "claude-code", enabled: true, cliPath: null },
  ]);
});

it("connects by hand where it failed and can be asked", () => {
  const away = at("away", "failed", { blocked: "away isn't connected" });
  expect(toConnect([at("desk", "failed"), at("laptop", "connected"), away], upToDate)).toEqual(["desk"]);
  expect(toConnect([at("desk", "failed")], () => true)).toEqual([]);
});

it("says why an agent can't be connected where no machine that has it can be asked", () => {
  const away = at("away", "not-connected", { blocked: "away isn't connected" });
  const none = at("spare", "absent", NOT_THERE);
  expect(outOfReach([away, none], upToDate)).toBe("away isn't connected");
  expect(outOfReach([at("desk", "failed")], () => true)).toBe("desk needs an update first");
  // One that can is enough, and so is one with the board in its config, which only has to be switched on.
  expect(outOfReach([away, at("desk", "not-connected")], upToDate)).toBeNull();
  expect(outOfReach([away, at("desk", "connected")], upToDate)).toBeNull();
  expect(outOfReach([none], upToDate)).toBeNull();
});
