import { ServiceSwitches } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { runSetupCommand, SETUP_USAGE, type SetupDeps } from "./setup.ts";

/** A fake terminal and service: records what setup ran, answers questions in turn. */
function fakeSetup(overrides: Partial<SetupDeps> & { answers?: string[]; connects?: number } = {}) {
  const { answers = [], connects = 0, ...rest } = overrides;
  const lines: string[] = [];
  const ran: string[] = [];
  let switches = ServiceSwitches.parse({});
  const deps: SetupDeps = {
    platform: "linux",
    ask: async (question) => {
      lines.push(question);
      return answers.shift() ?? "";
    },
    out: (line) => lines.push(line),
    service: async (args) => {
      ran.push(`service ${args.join(" ")}`);
      // `install --cortex` switches Cortex on itself.
      if (args.includes("--cortex")) switches = { ...switches, cortex: true };
      return 0;
    },
    connect: async (args) => {
      ran.push(`connect ${args.join(" ")}`);
      return connects;
    },
    switches: () => switches,
    setSwitches: (next) => (switches = next),
    oldBoard: () => null,
    exportOld: async () => {
      ran.push("old-boards export");
      return 0;
    },
    connectedTo: () => null,
    disconnect: "`connect stop`",
    cortexPort: 4319,
    ...rest,
  };
  return { deps, lines, ran, switches: () => switches };
}

describe("setup", () => {
  it("asks nothing without a terminal", async () => {
    const piped = fakeSetup({ ask: null });
    expect(await runSetupCommand([], piped.deps)).toBe(2);
    expect(piped.lines).toEqual([SETUP_USAGE]);
    expect(await runSetupCommand(["elsewhere"], piped.deps)).toBe(2);
    expect(piped.ran).toEqual([]);
  });

  it("won't run Cortex here while this machine's runner works for a Cortex elsewhere", async () => {
    const { deps, ran, lines } = fakeSetup({
      connectedTo: () => ({ name: "Work", url: "https://cortex.example.com" }),
    });
    expect(await runSetupCommand(["this-machine"], deps)).toBe(1);
    expect(ran).toEqual([]);
    expect(lines.join("\n")).toContain("connect stop");
    // A tunnel to a Cortex elsewhere is on loopback too, at another port.
    const tunnel = fakeSetup({ connectedTo: () => ({ name: "Work", url: "http://127.0.0.1:9000" }) });
    expect(await runSetupCommand(["this-machine"], tunnel.deps)).toBe(1);
    expect(tunnel.ran).toEqual([]);
    const own = fakeSetup({ connectedTo: () => ({ name: "Mine", url: "http://127.0.0.1:4319" }) });
    expect(await runSetupCommand(["this-machine"], own.deps)).toBe(0);
    expect(own.ran).toEqual(["service install --cortex"]);
  });

  it("won't connect elsewhere while this machine runs its own Cortex", async () => {
    const { deps, ran, lines, switches } = fakeSetup();
    deps.setSwitches({ ...switches(), cortex: true });
    expect(await runSetupCommand(["elsewhere", "https://cortex.example.com", "K7P4-9QXM"], deps)).toBe(1);
    expect(ran).toEqual([]);
    expect(lines.at(-1)).toContain("service cortex off");
  });

  it("leaves the old boards alone and says where this machine's Cortex brings them in", async () => {
    const { deps, lines, ran } = fakeSetup({ oldBoard: () => "/home/u/.board" });
    expect(await runSetupCommand(["this-machine"], deps)).toBe(0);
    expect(lines.at(-1)).toContain("in /home/u/.board, left as they are");
    expect(lines.at(-1)).toContain("http://127.0.0.1:4319");
    expect(lines.at(-1)).toContain("Settings › Boards");
    expect(ran).not.toContain("old-boards export");
  });

  it("offers a Cortex elsewhere the old boards in a file, written only when wanted", async () => {
    const url = "https://cortex.example.com";
    const yes = fakeSetup({ oldBoard: () => "/home/u/.board", answers: [""] });
    expect(await runSetupCommand(["elsewhere", url, "K7P4-9QXM"], yes.deps)).toBe(0);
    expect(yes.lines).toContain("Write the file now? [Y/n] ");
    expect(yes.ran.at(-1)).toBe("old-boards export");

    const no = fakeSetup({ oldBoard: () => "/home/u/.board", answers: ["n"] });
    expect(await runSetupCommand(["elsewhere", url, "K7P4-9QXM"], no.deps)).toBe(0);
    expect(no.ran).not.toContain("old-boards export");
    expect(no.lines.at(-1)).toContain("old-boards export");

    // Not connected: nothing is offered.
    const failed = fakeSetup({ oldBoard: () => "/home/u/.board", connects: 1 });
    expect(await runSetupCommand(["elsewhere", url, "K7P4-9QXM"], failed.deps)).toBe(1);
    expect(failed.ran).not.toContain("old-boards export");
  });
});
