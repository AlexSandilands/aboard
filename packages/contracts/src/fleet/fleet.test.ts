import { describe, expect, it } from "vitest";
import { BRAND, brandEnv } from "../brand.ts";
import {
  FLEET_DESCRIPTOR_PATH,
  FLEET_UPDATE_PATH,
  MachineStatus,
  UpdateMachineRequest,
  compareReleaseVersions,
} from "./fleet.ts";
import { runnerInstallScript } from "./runnerInstall.ts";

describe("the paths two protocols share", () => {
  it("never move: a server of any version looks for them here", () => {
    expect([FLEET_DESCRIPTOR_PATH, FLEET_UPDATE_PATH]).toEqual(["/machine/descriptor", "/machine/update"]);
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

describe("the runner install script", () => {
  const script = runnerInstallScript("1.4.2");

  it("installs the version it was published with, under the brand's names", () => {
    expect(script).toContain('version="1.4.2"');
    expect(script).toContain(`${BRAND.id}-server-$version-$platform`);
    expect(script).toContain(`${brandEnv("PORT")}="$port"`);
    expect(script).toContain("/releases/download/v$version");
  });
});
