import { describe, expect, it } from "vitest";
import { BRAND, brandEnv } from "../brand.ts";
import {
  ConnectMachineT3Input,
  FLEET_DESCRIPTOR_PATH,
  FLEET_UPDATE_PATH,
  MachinePrefix,
  MachineT3Offer,
  machineT3Ready,
  machineT3Unavailable,
  MachineStatus,
  UpdateMachineRequest,
  compareReleaseVersions,
  suggestMachinePrefix,
  T3_NOT_ANSWERING,
  t3OddAnswer,
} from "./fleet.ts";
import { cliInstallCommand, cliInstallScript } from "./cliInstall.ts";
import { runnerConnectCommand, runnerInstallCommand, runnerInstallScript, serverPlatformOf } from "./runnerInstall.ts";

describe("the paths two protocols share", () => {
  it("never move: a server of any version looks for them here", () => {
    expect([FLEET_DESCRIPTOR_PATH, FLEET_UPDATE_PATH]).toEqual(["/machine/descriptor", "/machine/update"]);
  });
});

describe("machine prefixes", () => {
  it("are one to three capitals or digits starting with a letter", () => {
    expect(MachinePrefix.parse(" e ")).toBe("E");
    expect(MachinePrefix.parse("e2")).toBe("E2");
    expect(MachinePrefix.safeParse("7E").success).toBe(false);
    expect(MachinePrefix.safeParse("ABCD").success).toBe(false);
    expect(MachinePrefix.safeParse("").success).toBe(false);
  });

  it("are suggested from the name, skipping the ones taken", () => {
    expect(suggestMachinePrefix("engine", [])).toBe("E");
    expect(suggestMachinePrefix("engine", ["E"])).toBe("EN");
    expect(suggestMachinePrefix("engine", ["e", "EN", "EG", "EI", "EE"])).toBe("E2");
    expect(suggestMachinePrefix("42", [])).toBe("M");
    expect(suggestMachinePrefix("mac-mini", ["M"])).toBe("MA");
  });
});

describe("release versions", () => {
  it("compare by number, with a pre-release before its release", () => {
    expect(compareReleaseVersions("1.4.2", "1.4.2")).toBe(0);
    expect(compareReleaseVersions("1.4.2", "1.10.0")).toBe(-1);
    expect(compareReleaseVersions("2.0.0", "1.99.99")).toBe(1);
    expect(compareReleaseVersions("1.5.0-beta.1", "1.5.0")).toBe(-1);
    expect(compareReleaseVersions("1.5.0", "1.5.0-beta.1")).toBe(1);
    expect(compareReleaseVersions("1.5.0-rc.2", "1.5.0-rc.10")).toBe(-1);
    expect(compareReleaseVersions("1.5.0-rc.10", "1.5.0-rc.2")).toBe(1);
    expect(compareReleaseVersions("1.5.0-rc.2", "1.5.0-rc.2")).toBe(0);
    expect(compareReleaseVersions("1.5.0-rc.2", "1.5.0")).toBe(-1);
    expect(compareReleaseVersions("1.5.0-rc", "1.5.0-rc.1")).toBe(-1);
    expect(compareReleaseVersions("1.5.0-beta.1", "1.5.0-rc.1")).toBe(-1);
  });

  it("are all an update may name", () => {
    expect(UpdateMachineRequest.parse({ version: "1.4.2" })).toEqual({ version: "1.4.2", now: false });
    const accepted = (version: string) => UpdateMachineRequest.safeParse({ version }).success;
    expect(["../1.0.0", "1.0", "v1.0.0", "1.0.0/x", "latest"].filter(accepted)).toEqual([]);
  });

  it("map Node's platform and arch to a release platform", () => {
    expect(serverPlatformOf("linux", "x64")).toBe("linux-x64");
    expect(serverPlatformOf("darwin", "arm64")).toBe("darwin-arm64");
    expect(serverPlatformOf("win32", "x64")).toBeNull();
  });
});

describe("machine status", () => {
  it("drops a login this version doesn't know", () => {
    const status = MachineStatus.parse({
      version: "1.4.2",
      platform: "linux-x64",
      runsInFlight: 0,
      logins: [
        { name: "gh", state: "ok", detail: null },
        { name: "jj", state: "ok", detail: null },
      ],
      update: { state: "idle", targetVersion: null, error: null },
      selfUpdate: true,
    });
    expect(status.logins.map((l) => l.name)).toEqual(["gh"]);
  });

  const base = {
    version: "1.4.2",
    platform: "linux-x64",
    runsInFlight: 0,
    logins: [],
    update: { state: "idle", targetVersion: null, error: null },
    selfUpdate: true,
  };

  it("reads a runner's T3 Code, and one from before it reported none", () => {
    expect(MachineStatus.parse(base).t3).toBeNull();
    expect(MachineStatus.parse({ ...base, t3: { state: "read-only", detail: null } }).t3).toEqual({
      state: "read-only",
      detail: null,
    });
  });

  it("reads each project's push, drops one it can't read, and reads a runner that sends none", () => {
    const push = {
      projectId: "p1",
      title: "aboard",
      transport: "https",
      host: "github.com",
      state: "ok",
      detail: null,
      command: null,
    };
    expect(MachineStatus.parse(base).pushes).toBeNull();
    expect(MachineStatus.parse({ ...base, pushes: "lots" }).pushes).toBeNull();
    expect(MachineStatus.parse({ ...base, pushes: [push, { ...push, state: "levitating" }] }).pushes).toEqual([push]);
  });

  it("reads the OS and readiness items of a newer runner, dropping what it can't, and none from an older one", () => {
    expect(MachineStatus.parse(base)).toMatchObject({ os: null, readiness: null });
    const tmux = { id: "tmux", group: "cli", state: "missing", detail: null, fix: null };
    const status = MachineStatus.parse({
      ...base,
      os: { id: "arch", name: "Arch Linux", packageManager: "pkgsrc" },
      readiness: [tmux, { ...tmux, id: "x", group: "telepathy" }, { ...tmux, id: "y", state: "meh" }],
    });
    // A package manager this board has no command for reads as unknown; the rest of the OS stays.
    expect(status.os).toEqual({ id: "arch", name: "Arch Linux", packageManager: null });
    expect(status.readiness).toEqual([tmux]);
    expect(MachineStatus.parse({ ...base, readiness: "yes" }).readiness).toBeNull();
  });

  it("reads what kind of computer it is, and none from an older runner or one it doesn't know", () => {
    expect(MachineStatus.parse({ ...base, kind: "laptop" }).kind).toBe("laptop");
    expect(MachineStatus.parse(base).kind).toBeNull();
    expect(MachineStatus.parse({ ...base, kind: "mainframe" }).kind).toBeNull();
  });

  it("drops only the T3 part when its state is one this version doesn't know", () => {
    const status = MachineStatus.parse({ ...base, t3: { state: "sleeping", detail: null } });
    expect(status.t3).toBeNull();
    expect(status.version).toBe("1.4.2");
  });
});

describe("connecting a machine's T3 Code", () => {
  it("takes a pairing link or token, trimmed", () => {
    expect(ConnectMachineT3Input.parse({ value: "  t3code://app/pair#token=ABC  " }).value).toBe(
      "t3code://app/pair#token=ABC",
    );
    expect(ConnectMachineT3Input.safeParse({ value: "   " }).success).toBe(false);
  });

  it("reads the offer a session error carries only when it names the machine", () => {
    expect(MachineT3Offer.safeParse({ t3: "offer", machineId: "m1" }).success).toBe(true);
    expect(MachineT3Offer.safeParse({ t3: "offer" }).success).toBe(false);
  });
});

describe("the runner install script", () => {
  const script = runnerInstallScript("1.4.2");

  it("installs the version it was published with, under the brand's names", () => {
    expect(script).toContain('version="1.4.2"');
    expect(script).toContain(`${BRAND.id}-server-$version-$platform`);
    expect(script).toContain(`${brandEnv("PORT")}="$port"`);
    expect(script).toContain("/releases/download/v$version");
  });

  it("never reads stdin, so it can be piped into sh", () => {
    // Every program that could read the script's own text off stdin is given /dev/null.
    const readers = script.split("\n").filter((line) => /^\s*(curl|"\$bin\/)/.test(line) || /-lic/.test(line));
    expect(readers.length).toBeGreaterThanOrEqual(4);
    expect(readers.filter((line) => !line.includes("</dev/null"))).toEqual([]);
  });

  it("is the command the board shows", () => {
    expect(runnerInstallCommand("1.4.2")).toMatch(/^curl -fsSL https:\/\/.+\/v1\.4\.2\/install-runner\.sh \| sh$/);
    expect(runnerInstallCommand("1.4.2", { baseUrl: "http://files.test/r" })).toBe(
      "curl -fsSL http://files.test/r/install-runner.sh | sh -s -- --base-url http://files.test/r",
    );
    // A URL the shell would split or expand is one quoted word in both places.
    expect(runnerInstallCommand("1.4.2", { baseUrl: "file:///tmp/my release" })).toBe(
      "curl -fsSL 'file:///tmp/my release/install-runner.sh' | sh -s -- --base-url 'file:///tmp/my release'",
    );
  });

  it("joins the board in the same line, with the address one word to the shell", () => {
    const join = { url: "https://board.example.com/b/k3f9x2ab", code: "K7P4-9QXM" };
    // The board's own version, a pre-release too: `latest` never names one.
    expect(runnerInstallCommand("1.5.0-rc.2", { join })).toMatch(
      /^curl -fsSL https:\/\/.+\/v1\.5\.0-rc\.2\/install-runner\.sh \| sh -s -- --join https:\/\/board\.example\.com\/b\/k3f9x2ab K7P4-9QXM$/,
    );
    expect(runnerInstallCommand("1.4.2", { baseUrl: "http://files.test/r", join })).toBe(
      "curl -fsSL http://files.test/r/install-runner.sh | sh -s -- --base-url http://files.test/r " +
        "--join https://board.example.com/b/k3f9x2ab K7P4-9QXM",
    );
    // zsh looks for files named by an IPv6 address, and a URL's host may hold what ends a command.
    for (const [url, quoted] of [
      ["http://[fd7a:115c:a1e0::1]:4319", "'http://[fd7a:115c:a1e0::1]:4319'"],
      ["https://a;reboot;'$(id)'.example.com", "'https://a;reboot;'\\''$(id)'\\''.example.com'"],
    ] as const) {
      expect(runnerInstallCommand("1.4.2", { join: { url, code: "K7P4-9QXM" } })).toMatch(/ K7P4-9QXM$/);
      expect(runnerInstallCommand("1.4.2", { join: { url, code: "K7P4-9QXM" } })).toContain(` --join ${quoted} `);
      expect(runnerConnectCommand({ url, code: "K7P4-9QXM" })).toContain(` connect ${quoted} `);
    }
  });
});

describe("the command line's install script", () => {
  it("is one line, for the version it was published with, and never reads stdin", () => {
    expect(cliInstallCommand("1.4.2")).toMatch(/^curl -fsSL https:\/\/.+\/v1\.4\.2\/install-cli\.sh \| sh$/);
    const script = cliInstallScript("1.4.2");
    expect(script).toContain('version="1.4.2"');
    const readers = script.split("\n").filter((line) => /^\s*(curl |"\$root\/)/.test(line));
    expect(readers.length).toBe(3);
    expect(readers.filter((line) => !line.includes("</dev/null"))).toEqual([]);
  });
});

describe("machineT3Unavailable", () => {
  const t3 = (state: "connected" | "read-only" | "not-connected" | "not-running" | "error") => ({
    state,
    detail: null,
  });

  it("is null when the machine's T3 Code can start threads, or when that isn't known yet", () => {
    expect(machineT3Unavailable("engine", t3("connected"))).toBeNull();
    expect(machineT3Unavailable("engine", null)).toBeNull();
  });

  it("says why it can't, and where to fix it", () => {
    expect(machineT3Unavailable("engine", t3("not-connected"))).toBe(
      "engine's T3 Code isn't connected: connect it under Settings › Cortex › engine",
    );
    expect(machineT3Unavailable("engine", t3("not-running"))).toBe("T3 Code isn't running on engine");
    expect(machineT3Unavailable("engine", { state: "not-running", detail: t3OddAnswer("HTTP 500") })).toBe(
      "T3 Code on engine is running but gave an unexpected answer",
    );
    expect(machineT3Unavailable("engine", { state: "not-running", detail: T3_NOT_ANSWERING })).toBe(
      "T3 Code on engine is running but isn't answering",
    );
    expect(machineT3Unavailable("engine", t3("read-only"))).toContain("read-only");
    expect(machineT3Unavailable("engine", t3("error"))).toContain("connect it again");
  });
});

describe("machineT3Ready", () => {
  const machine = (over: Partial<Parameters<typeof machineT3Ready>[0]> = {}) => ({
    connection: "connected" as const,
    takesWork: "yes" as const,
    t3: { state: "connected" as const, detail: null },
    ...over,
  });

  it("is a connected machine of the board whose T3 Code can start threads", () => {
    expect(machineT3Ready(machine())).toBe(true);
  });

  it("isn't one that is away, works for another board, or whose T3 Code can't start threads or hasn't said", () => {
    expect(machineT3Ready(machine({ connection: "unreachable" }))).toBe(false);
    expect(machineT3Ready(machine({ takesWork: "no" }))).toBe(false);
    expect(machineT3Ready(machine({ takesWork: "picked" }))).toBe(true);
    expect(machineT3Ready(machine({ t3: { state: "read-only", detail: null } }))).toBe(false);
    expect(machineT3Ready(machine({ t3: { state: "not-connected", detail: null } }))).toBe(false);
    expect(machineT3Ready(machine({ t3: null }))).toBe(false);
  });
});
