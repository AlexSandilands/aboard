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
  it("runs Cortex on this machine by default, through the background service", async () => {
    const { deps, ran, switches, lines } = fakeSetup({ answers: [""] });
    expect(await runSetupCommand([], deps)).toBe(0);
    expect(lines.some((line) => line.includes("This machine (recommended)"))).toBe(true);
    expect(ran).toEqual(["service install --cortex"]);
    expect(switches().cortex).toBe(true);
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

  it("says how to run Cortex where there is no service, and that it runs only while it is run", async () => {
    const { deps, ran, lines } = fakeSetup({ platform: "win32" });
    expect(await runSetupCommand(["this-machine"], deps)).toBe(0);
    expect(ran).toEqual([]);
    expect(lines.join("\n")).toContain("--cortex");
    expect(lines.join("\n")).toContain("always on");
  });

  it("connects the runner to a Cortex elsewhere with a code, and runs the runner alone in the service", async () => {
    const { deps, ran, switches } = fakeSetup();
    deps.setSwitches({ ...switches(), runner: false });
    expect(await runSetupCommand(["elsewhere", "https://cortex.example.com", "K7P4-9QXM"], deps)).toBe(0);
    expect(ran).toEqual(["connect https://cortex.example.com K7P4-9QXM", "service install"]);
    expect(switches()).toMatchObject({ runner: true, cortex: false });
  });

  it("offers two places, and for somewhere else points to the hosting guide and asks the address", async () => {
    const { deps, ran, lines } = fakeSetup({ answers: ["2", "https://cortex.example.com"] });
    expect(await runSetupCommand([], deps)).toBe(0);
    expect(lines.filter((line) => /^ {2}\d\)/.test(line))).toHaveLength(2);
    expect(lines).toContain("Choose 1 or 2 [1]: ");
    expect(lines.join("\n")).toContain("docs/guide/hosting.md");
    // `connect` asks for the code itself.
    expect(ran).toEqual(["connect https://cortex.example.com", "service install"]);
  });

  it("still takes cloud on the command line, as another word for elsewhere", async () => {
    const run = async (word: string) => {
      const { deps, ran, lines } = fakeSetup({ oldBoard: () => "/home/u/.board" });
      expect(await runSetupCommand([word, "https://cortex.example.com", "K7P4-9QXM"], deps)).toBe(0);
      return { ran, lines };
    };
    expect(await run("cloud")).toEqual(await run("elsewhere"));
  });

  it("installs nothing when the connection fails", async () => {
    const { deps, ran } = fakeSetup({ connects: 1 });
    expect(await runSetupCommand(["cloud", "https://cortex.example.com", "BAD"], deps)).toBe(1);
    expect(ran).toEqual(["connect https://cortex.example.com BAD"]);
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

  it("refuses an unknown choice, and asks nothing without a terminal", async () => {
    const unknown = fakeSetup({ answers: ["3"] });
    expect(await runSetupCommand([], unknown.deps)).toBe(1);
    expect(unknown.ran).toEqual([]);
    expect(await runSetupCommand(["somewhere"], fakeSetup().deps)).toBe(2);
    expect(await runSetupCommand(["this-machine", "https://x"], fakeSetup().deps)).toBe(2);
    const piped = fakeSetup({ ask: null });
    expect(await runSetupCommand([], piped.deps)).toBe(2);
    expect(piped.lines).toEqual([SETUP_USAGE]);
    expect(await runSetupCommand(["elsewhere"], piped.deps)).toBe(2);
  });
});
