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
  const base = {
    version: "1.4.2",
    platform: "linux-x64",
    runsInFlight: 0,
    logins: [],
    update: { state: "idle", targetVersion: null, error: null },
    selfUpdate: true,
  };

  it("reads an older runner's, and keeps what it can of a newer one's", () => {
    // Unread, a machine looks offline, and can't be told to update.
    const unsaid = { os: null, readiness: null, pushes: null, kind: null, t3: null };
    expect(MachineStatus.parse(base)).toMatchObject({ ...base, ...unsaid });

    const login = { name: "gh", state: "ok", detail: null };
    const push = {
      projectId: "p1",
      title: "aboard",
      transport: "https",
      host: "github.com",
      state: "ok",
      detail: null,
      command: null,
    };
    const tmux = { id: "tmux", group: "cli", state: "missing", detail: null, fix: null };
    const os = { id: "arch", name: "Arch Linux", packageManager: "pacman" };
    const t3 = { state: "read-only", detail: null };
    const known = { ...base, logins: [login], pushes: [push], readiness: [tmux], os, kind: "laptop", t3 };
    expect(MachineStatus.parse(known)).toMatchObject(known);

    const newer = {
      ...base,
      logins: [login, { ...login, name: "jj" }],
      pushes: [push, { ...push, state: "levitating" }],
      readiness: [tmux, { ...tmux, id: "x", group: "telepathy" }, { ...tmux, id: "y", state: "meh" }],
      os: { ...os, packageManager: "pkgsrc" },
      kind: "mainframe",
      t3: { ...t3, state: "sleeping" },
    };
    expect(MachineStatus.parse(newer)).toMatchObject({
      ...base,
      logins: [login],
      pushes: [push],
      readiness: [tmux],
      os: { ...os, packageManager: null },
      kind: null,
      t3: null,
    });
    expect(MachineStatus.parse({ ...base, pushes: "lots", readiness: "yes" })).toMatchObject({ ...base, ...unsaid });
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
