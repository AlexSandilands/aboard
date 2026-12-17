import { describe, expect, it } from "vitest";
import { browsedLabel, browseFrom, dataUrlBlob, iconMachineFilter } from "./folderBrowser.logic";
import { machineOptions, shownMachine, type PickerMachine } from "./machinePicker.logic";

const machine = (id: string, connection: PickerMachine["connection"] = "connected"): PickerMachine => ({
  id,
  instanceId: `i-${id}`,
  name: id,
  connection,
  lastSeenAt: "2026-12-03T10:00:00.000Z",
  update: null,
});
const now = new Date("2026-12-17T12:00:00.000Z");

describe("the folder browser", () => {
  it("opens at the folder typed, else the home folder of the machine's user", () => {
    expect(browseFrom("  ~/notes ")).toBe("~/notes");
    expect(browseFrom("")).toBe("");
  });

  it("is headed by the folder it lists, or the home folder it is asking for", () => {
    expect(browsedLabel({ path: "/home/me/notes" }, "devbox")).toBe("/home/me/notes");
    expect(browsedLabel(undefined, "devbox")).toBe("devbox's home folder");
  });
});

describe("the icon picker's machine", () => {
  const checkouts = { devbox: "ready", spare: "not-set-up", old: "missing" } as const;
  const checkoutOf = (id: string) => {
    const state = checkouts[id as keyof typeof checkouts];
    return state ? { state } : undefined;
  };

  it("can be one with the project's folder, or one that can't say; not one without it", () => {
    const filter = iconMachineFilter({ onMachine: null }, checkoutOf);
    expect(filter(machine("devbox"))).toBeNull();
    expect(filter(machine("spare"))).toBe("Not set up");
    expect(filter(machine("old"))).toBe("Its folder isn't there any more");
    expect(filter(machine("unknown"))).toBeNull();
  });

  it("is the folder's own machine for a project keyed by one", () => {
    const filter = iconMachineFilter({ onMachine: { machineId: "spare" } }, checkoutOf);
    expect(filter(machine("spare"))).toBeNull();
    expect(filter(machine("devbox"))).toBe("Its folder is on another machine");
  });

  it("starts on a machine that has the project, with offline ones saying since when", () => {
    const options = machineOptions([machine("spare"), machine("away", "unreachable"), machine("devbox")], {
      thisComputer: null,
      unavailable: iconMachineFilter({ onMachine: null }, checkoutOf),
      now,
    });
    expect(options.map((o) => [o.id, o.reason])).toEqual([
      ["devbox", null],
      ["spare", "Not set up"],
      ["away", expect.stringMatching(/^Offline since /)],
    ]);
    expect(shownMachine(null, options)).toBe("devbox");
  });
});

describe("dataUrlBlob", () => {
  it("gives the bytes and type of a candidate's data URL", async () => {
    const blob = dataUrlBlob("data:image/png;base64,eHh4");
    expect(blob.type).toBe("image/png");
    expect(await blob.text()).toBe("xxx");
  });

  it("refuses anything but a base64 data URL", () => {
    expect(() => dataUrlBlob("https://example.com/a.png")).toThrow("Not a base64 data URL");
  });
});
