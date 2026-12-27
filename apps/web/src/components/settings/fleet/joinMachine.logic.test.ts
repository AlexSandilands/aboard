import type { JoinAddress, JoinCodeStatus, Machine, TaskHold, TaskStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canJoinAt,
  countdown,
  joinCommands,
  joinStep,
  joinUrlFrom,
  proxyPaths,
  replacedTasks,
} from "./joinMachine.logic";

const status = (over: Partial<JoinCodeStatus> = {}): JoinCodeStatus => ({
  id: "c1",
  state: "waiting",
  expiresAt: "2026-12-15T10:10:00.000Z",
  machine: null,
  ...over,
});
const engine = { id: "m1", name: "engine" } as Machine;

describe("what became of a code", () => {
  const step = (s: JoinCodeStatus | null, machines: Machine[] = []) => joinStep({ status: s, gone: false }, machines);

  it("waits until somebody uses it, and before it was first read", () => {
    expect(step(null)).toEqual({ kind: "waiting" });
    expect(step(status())).toEqual({ kind: "waiting" });
  });

  it("names who is connecting, then who joined", () => {
    const machine = { name: "engine", id: null, again: false };
    expect(step(status({ state: "taken", machine }))).toEqual({ kind: "taken", name: "engine" });
    const joined = status({ state: "joined", machine: { ...machine, id: "m1" } });
    expect(step(joined, [engine])).toEqual({ kind: "joined", name: "engine", again: false, machine: engine });
    // Renamed on its card meanwhile.
    expect(step(joined, [{ ...engine, name: "big one" }])).toMatchObject({ name: "big one" });
    // The Fleet hasn't been read again yet, or it was removed there.
    expect(step(joined)).toEqual({ kind: "joined", name: "engine", again: false, machine: null });
  });

  it("says why a code is no good any more", () => {
    expect(step(status({ state: "expired" }))).toMatchObject({
      kind: "ended",
      text: expect.stringContaining("expired"),
    });
    expect(step(status({ state: "cancelled" }))).toMatchObject({ kind: "ended" });
    // The last answer still said waiting.
    expect(joinStep({ status: status(), gone: true }, [])).toMatchObject({
      kind: "ended",
      text: expect.stringContaining("restarted"),
    });
  });
});

describe("the command to run on the machine", () => {
  it("counts down to when the code expires", () => {
    const at = (time: string) => countdown("2026-12-15T10:10:00.000Z", new Date(`2026-12-15T${time}Z`));
    expect(at("10:00:00.000")).toBe("10:00");
    expect(at("10:00:19.500")).toBe("9:41");
    expect(at("10:09:55.000")).toBe("0:05");
    expect(at("10:30:00.000")).toBe("0:00");
  });

  it("takes the address as typed", () => {
    expect(joinUrlFrom(" https://board.example.com/settings ")).toBe("https://board.example.com");
    expect(joinUrlFrom("100.101.102.103:4317")).toBe("http://100.101.102.103:4317");
    expect(joinUrlFrom("")).toBeNull();
  });

  it("needs a board that answers there: one that listens, or https in front of it", () => {
    const url = "http://100.101.102.103:4317";
    expect(canJoinAt(url, { url, listens: true, fixed: false })).toBe(true);
    expect(canJoinAt(url, { url, listens: false, fixed: false })).toBe(false);
    expect(canJoinAt("https://board.example.com", { url, listens: false, fixed: false })).toBe(true);
    expect(canJoinAt(null, { url: null, listens: true, fixed: false })).toBe(false);
  });

  describe("the lines to paste", () => {
    const url = "http://100.85.171.17:4319";
    const code = { code: "222S-W6Q2" };
    const fleet = (over: Partial<JoinAddress> = {}, releaseAvailable = true) => ({
      joinAddress: { url, listens: true, fixed: false, ...over },
      version: "9.8.7-rc.1",
      releaseAvailable,
      releaseUrl: null,
    });

    // The server's version, whatever this page was built as: a tab may be open since before an update.
    it("are one that installs the server's version and joins, and one for a machine with the runner", () => {
      const commands = joinCommands(url, fleet(), code, "");
      expect(commands?.install).toMatch(
        /^curl -fsSL https:\/\/.+\/v9\.8\.7-rc\.1\/install-runner\.sh \| sh -s -- --join http:\/\/100\.85\.171\.17:4319 222S-W6Q2$/,
      );
      expect(commands?.connect).toMatch(/-server connect http:\/\/100\.85\.171\.17:4319 222S-W6Q2$/);
      const files = joinCommands(url, { ...fleet(), releaseUrl: "http://files.test/r" }, code, "");
      expect(files?.install).toContain("sh -s -- --base-url http://files.test/r --join ");
    });

    it("have nothing to install from a server run from source", () => {
      expect(joinCommands(url, fleet({}, false), code, "")).toMatchObject({
        install: null,
        connect: expect.stringContaining("connect http://100.85.171.17:4319 222S-W6Q2"),
      });
    });

    it("are there only with a code, at an address the machine can reach, as the warning says", () => {
      // Not listening beyond this computer: a copyable command would never connect.
      expect(joinCommands(url, fleet({ listens: false }), code, "")).toBeNull();
      expect(joinCommands(url, fleet(), null, "")).toBeNull();
      const proxied = joinCommands("https://board.example.com", fleet({ listens: false }), code, "/b/k3f9x2ab");
      expect(proxied?.install).toContain(" --join https://board.example.com/b/k3f9x2ab 222S-W6Q2");
    });
  });
});

describe("the tasks of a machine being replaced", () => {
  it("tells those that go on there from those that come back", () => {
    const task = (id: string, taskStatus: TaskStatus, machineId: string | null = "m1") => ({
      id,
      status: taskStatus,
      hold: machineId ? ({ machineId } as TaskHold) : null,
    });
    const tasks = [
      task("a", "planned"),
      task("b", "in_progress"),
      task("c", "review"),
      task("d", "done"),
      task("e", "in_progress", "m2"),
      task("f", "planned", null),
    ];
    const { started, planned } = replacedTasks(tasks, "m1");
    expect(started.map((t) => t.id)).toEqual(["b", "c"]);
    expect(planned.map((t) => t.id)).toEqual(["a"]);
  });
});

describe("proxyPaths", () => {
  it("names the paths a machine calls, under the board's own address when the page has one", () => {
    expect(proxyPaths("")).toEqual(["/fleet/connect", "/fleet/join"]);
    expect(proxyPaths("/b/main")).toEqual(["/b/main/fleet/connect", "/b/main/fleet/join"]);
  });
});
