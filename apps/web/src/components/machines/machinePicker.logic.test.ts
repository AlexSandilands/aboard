import { describe, expect, it } from "vitest";
import {
  connectionReason,
  defaultMachine,
  machineOptions,
  noMachineText,
  offlineSince,
  shownMachine,
  type PickerMachine,
} from "./machinePicker.logic";

const NOW = new Date("2026-12-17T15:00:00");
const machine = (id: string, over: Partial<PickerMachine> = {}): PickerMachine => ({
  id,
  instanceId: `instance-${id}`,
  name: id,
  connection: "connected",
  lastSeenAt: null,
  update: null,
  ...over,
});
const options = (machines: PickerMachine[], thisComputer: string | null = null) =>
  machineOptions(machines, { thisComputer, now: NOW });

describe("offlineSince", () => {
  it("gives the time when it was last seen today, and the day before that", () => {
    const today = new Date("2026-12-17T14:02:00");
    const before = new Date("2026-12-03T14:02:00");
    expect(offlineSince(today.toISOString(), NOW)).toBe(
      `Offline since ${today.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
    );
    expect(offlineSince(before.toISOString(), NOW)).toBe(
      `Offline since ${before.toLocaleDateString([], { month: "short", day: "numeric" })}`,
    );
  });

  it("says it can't be reached when it never answered", () => {
    expect(offlineSince(null, NOW)).toBe("Can't be reached");
  });
});

describe("connectionReason", () => {
  it("lets a connected machine be chosen", () => {
    expect(connectionReason(machine("a"), NOW)).toBeNull();
  });

  it("names why each other connection can't be", () => {
    expect(connectionReason(machine("a", { connection: "needs-update" }), NOW)).toBe("Needs an update");
    expect(connectionReason(machine("a", { connection: "revoked" }), NOW)).toBe("Credential revoked");
    expect(connectionReason(machine("a", { connection: "connecting" }), NOW)).toBe("Connecting");
    expect(connectionReason(machine("a", { connection: "unreachable" }), NOW)).toBe("Can't be reached");
    expect(
      connectionReason(machine("a", { connection: "unreachable", lastSeenAt: "2026-12-17T09:30:00" }), NOW),
    ).toMatch(/^Offline since /);
  });

  it("holds back a connected machine while it restarts on a new version", () => {
    const update = { state: "restarting", targetVersion: "2.0.0", error: null } as const;
    expect(connectionReason(machine("a", { update }), NOW)).toBe("Updating");
    expect(connectionReason(machine("a", { update: { ...update, state: "waiting" } }), NOW)).toBeNull();
  });
});

describe("machineOptions", () => {
  it("puts this computer first, then those that can be chosen, keeping the Fleet's order", () => {
    const list = options(
      [
        machine("gone", { connection: "unreachable" }),
        machine("b"),
        machine("old", { connection: "needs-update" }),
        machine("c"),
        machine("here"),
      ],
      "instance-here",
    );
    expect(list.map((o) => o.id)).toEqual(["here", "b", "c", "gone", "old"]);
    expect(list[0]).toEqual({ id: "here", name: "here", here: true, reason: null });
  });

  it("asks the caller's filter only of a machine its connection doesn't already rule out", () => {
    const asked: string[] = [];
    const list = machineOptions([machine("a"), machine("b", { connection: "needs-update" }), machine("c")], {
      thisComputer: null,
      now: NOW,
      unavailable: (m) => {
        asked.push(m.id);
        return m.id === "a" ? "No checkout of aboard" : null;
      },
    });
    expect(asked).toEqual(["a", "c"]);
    expect(list.map((o) => [o.id, o.reason])).toEqual([
      ["c", null],
      ["a", "No checkout of aboard"],
      ["b", "Needs an update"],
    ]);
  });

  it("keeps this computer first even when it can't be chosen, saying why", () => {
    const list = options([machine("b"), machine("here", { connection: "needs-update" })], "instance-here");
    expect(list.map((o) => o.id)).toEqual(["here", "b"]);
    expect(list[0]!.reason).toBe("Needs an update");
  });
});

describe("defaultMachine", () => {
  it("is this computer in the desktop app", () => {
    expect(defaultMachine(options([machine("b"), machine("here")], "instance-here"))).toBe("here");
  });

  it("is the first connected machine when this computer can't be chosen or isn't one", () => {
    const list = options(
      [machine("gone", { connection: "unreachable" }), machine("b"), machine("here", { connection: "revoked" })],
      "instance-here",
    );
    expect(defaultMachine(list)).toBe("b");
    expect(defaultMachine(options([machine("only")]))).toBe("only");
  });

  it("is none when no machine can be chosen", () => {
    expect(defaultMachine(options([machine("gone", { connection: "unreachable" })]))).toBeNull();
    expect(defaultMachine([])).toBeNull();
  });
});

describe("shownMachine", () => {
  const list = options([machine("a"), machine("b"), machine("gone", { connection: "unreachable" })]);

  it("keeps the user's choice while it can be chosen", () => {
    expect(shownMachine("b", list)).toBe("b");
  });

  it("falls back to the default with no choice, a machine gone offline or one no longer listed", () => {
    expect(shownMachine(null, list)).toBe("a");
    expect(shownMachine("gone", list)).toBe("a");
    expect(shownMachine("removed", list)).toBe("a");
  });
});

describe("noMachineText", () => {
  it("says nothing while a machine can be chosen", () => {
    expect(noMachineText(options([machine("a"), machine("b", { connection: "needs-update" })]))).toBeNull();
  });

  it("sends the user to Fleet when no machine has joined", () => {
    expect(noMachineText([])).toBe("No machine has joined this board yet. Add one in Settings › Integrations › Fleet.");
  });

  it("names each machine and why it can't be chosen", () => {
    const list = machineOptions([machine("desk", { connection: "needs-update" }), machine("laptop")], {
      thisComputer: null,
      now: NOW,
      unavailable: () => "No checkout of aboard",
    });
    expect(noMachineText(list)).toBe(
      "No machine can do this now: desk (needs an update), laptop (no checkout of aboard).",
    );
  });
});
