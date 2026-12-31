import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  DEFAULT_RUNNER_PORT,
  SERVER_LAUNCHER_NAME,
  SYSTEMD_UNIT,
  ServiceSwitches,
  brandEnv,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleaseInstall } from "../releaseInstall.ts";
import type { ServiceDeps } from "./cli.ts";
import { defaultDeps, keepConnected, type KeepConnectedDeps } from "./keepConnected.ts";

const HOME = "/home/u/runner";
const CORTEX = "/home/u/cortex";
const ROOT = `/home/u/.local/share/${SERVER_LAUNCHER_NAME}`;
const LAUNCHER = `${ROOT}/current/bin/${SERVER_LAUNCHER_NAME}`;
const UNIT = `/home/u/.config/systemd/user/${SYSTEMD_UNIT}`;

interface Computer {
  unit: string | null;
  switches: ServiceSwitches;
  active: boolean;
  enabled: boolean;
  current: string | null;
}

/** A computer with systemd: what a command does to it, and what goes wrong there. */
function computer(
  start: Partial<Computer> = {},
  options: {
    /** `systemctl --user <verb>` that fails. */
    fails?: string;
    /** Linger is off, and turning it on isn't allowed. */
    noLinger?: boolean;
    /** The service starts and its servers never answer. */
    mute?: boolean;
    installed?: Partial<KeepConnectedDeps["app"]>;
    deps?: Partial<KeepConnectedDeps>;
    service?: Partial<ServiceDeps>;
    /** Called once the service has been stopped. */
    onStop?: () => void;
  } = {},
) {
  const now: Computer = {
    unit: null,
    switches: ServiceSwitches.parse({}),
    active: false,
    enabled: false,
    current: null,
    ...start,
  };
  const commands: string[] = [];
  const fetched: string[] = [];
  const answers = () => now.active && !options.mute;
  const service: ServiceDeps = {
    platform: "linux",
    env: { PATH: "/app/bin", [brandEnv("HOME")]: HOME, [brandEnv("PORT")]: "4400" },
    userHome: "/home/u",
    uid: 501,
    user: "u",
    serverCommand: ["/tmp/.mount/electron", "/tmp/.mount/server.mjs"],
    dataDir: HOME,
    run(command, args) {
      const line = [command, ...args].join(" ");
      commands.push(line);
      if (options.fails && line.startsWith(`systemctl --user ${options.fails}`)) {
        return { status: 1, stdout: "", stderr: "no bus" };
      }
      const verb = args[1];
      if (command === "loginctl") {
        const denied = { status: 1, stdout: "", stderr: "Interactive authentication required." };
        if (options.noLinger) return args.includes("enable-linger") ? denied : { status: 0, stdout: "no", stderr: "" };
        return { status: 0, stdout: "yes", stderr: "" };
      }
      if (verb === "is-active") return { status: 0, stdout: now.active ? "active" : "inactive", stderr: "" };
      if (verb === "enable") now.enabled = true;
      if (verb === "disable") now.enabled = false;
      if (verb === "restart" || args.includes("--now")) now.active = verb !== "disable";
      if (verb === "disable") options.onStop?.();
      return { status: 0, stdout: "", stderr: "" };
    },
    writeFile: (path, contents) => {
      if (path === UNIT) now.unit = contents;
    },
    mkdir: () => {},
    removeFile: (path) => {
      if (path === UNIT) now.unit = null;
    },
    exists: (path) => path === UNIT && now.unit !== null,
    readFile: (path) => (path === UNIT ? now.unit : null),
    runnerUrl: async () => (answers() ? "http://127.0.0.1:4400" : null),
    runnerPid: async () => (answers() ? 100 : null),
    cortexUrl: async () => (answers() && now.switches.cortex ? "http://127.0.0.1:4319" : null),
    update: () => null,
    switches: () => now.switches,
    setSwitches: (next) => (now.switches = next),
    // No test waits: only the clock moves.
    sleep: async (ms) => void vi.setSystemTime(Date.now() + ms),
    out: () => {},
    ...options.service,
  };
  const releases: ReleaseInstall = {
    root: ROOT,
    platform: "linux-x64",
    nameOf: (version) => version,
    fetch: async (version) => void fetched.push(version),
    pointAt: (release) => (now.current = release),
    keepOnly: () => {},
  };
  const app = { runner: HOME, cortex: CORTEX, port: "4400" };
  const deps: KeepConnectedDeps = {
    service,
    app,
    installed: now.unit === null ? null : { ...app, ...options.installed },
    releases,
    current: async () => now.current,
    linkCommand: () => {},
    updating: () => false,
    newer: () => false,
    inUse: () => false,
    loginPath: async () => "/usr/bin:/home/u/.local/bin",
    ...options.deps,
  };
  return { now, commands, fetched, run: (...args: string[]) => keepConnected(args, deps) };
}

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const ON = ServiceSwitches.parse({ runner: true });
const CORTEX_ON = ServiceSwitches.parse({ cortex: true });
const OFF = ServiceSwitches.parse({ runner: false });
const unitOf = "ExecStart=x --service";
const running = (switches: ServiceSwitches): Partial<Computer> => ({
  unit: unitOf,
  switches,
  active: true,
  enabled: true,
  current: "1.2.0",
});

describe("putting the release in place", () => {
  // Windows' separators there, where this test runs too.
  const launcher = join(ROOT, "current", "bin", SERVER_LAUNCHER_NAME);

  it("installs the app's version where there is none or an older one, and never moves a newer one back", async () => {
    for (const current of [null, "1.1.0", "1.2.0-rc.1"]) {
      const { run, now, fetched } = computer({ current });
      expect(await run("fetch", "1.2.0")).toEqual({ ok: true, launcher });
      expect([now.current, fetched]).toEqual(["1.2.0", ["1.2.0"]]);
    }
    for (const current of ["1.2.0", "1.3.0"]) {
      const { run, now, fetched } = computer({ current });
      expect(await run("fetch", "1.2.0")).toEqual({ ok: true, launcher });
      expect([now.current, fetched]).toEqual([current, []]);
    }
  });

  it("says why it couldn't, and only takes a release's version", async () => {
    const { run } = computer({}, { deps: { current: async () => Promise.reject(new Error("no room")) } });
    expect(await run("fetch", "1.2.0")).toEqual({
      ok: false,
      why: expect.stringMatching(/didn't say its version \(no room\).*Run the install script again/),
    });
    expect((await run("fetch", "../x")).ok).toBe(false);
    expect((await computer({}, { deps: { releases: null } }).run("fetch", "1.2.0")).ok).toBe(false);
  });
});

describe("switching the service on", () => {
  it("runs the release's launcher on the app's own folder and port, with the PATH of a terminal", async () => {
    const { run, now } = computer();
    expect(await run("on", "runner", LAUNCHER)).toEqual({ ok: true });
    expect(now).toMatchObject({ active: true, enabled: true, switches: { runner: true, cortex: false } });
    expect(now.unit).toContain(`ExecStart="${LAUNCHER}" "--service"`);
    expect(now.unit).toContain(`${brandEnv("HOME")}=${HOME}"`);
    expect(now.unit).toContain(`${brandEnv("PORT")}=4400"`);
    expect(now.unit).toContain("PATH=/usr/bin:/home/u/.local/bin");
    expect(now.unit).not.toContain(".mount");
  });

  it("never lets the system ask for a password, and is on without linger", async () => {
    const { run, now, commands } = computer({}, { noLinger: true });
    expect(await run("on", "runner", LAUNCHER)).toEqual({ ok: true });
    expect(now.active).toBe(true);
    const asked = commands.filter((line) => line.startsWith("loginctl"));
    expect(asked).toContain("loginctl --no-ask-password enable-linger u");
    expect(asked.every((line) => line.startsWith("loginctl --no-ask-password "))).toBe(true);
  });

  it("runs Cortex, with the runner inside it, where the app does", async () => {
    const { run, now } = computer({ unit: unitOf, switches: OFF });
    expect(await run("on", "cortex", LAUNCHER)).toEqual({ ok: true });
    expect(now.switches).toMatchObject({ cortex: true, now: [] });
  });

  it("leaves nothing behind when systemd refuses a first install", async () => {
    for (const fails of ["daemon-reload", "enable", "restart"]) {
      const { run, now } = computer({}, { fails });
      expect(await run("on", "cortex", LAUNCHER)).toEqual({ ok: false, why: expect.stringContaining("no bus") });
      expect(now).toMatchObject({ unit: null, active: false, enabled: false, switches: ServiceSwitches.parse({}) });
    }
  });

  it("switches off again a service that never answers, and puts back the one that was there", async () => {
    const { run, now } = computer(
      { unit: "ExecStart=old --service", switches: OFF },
      { service: { runnerUrl: async () => null, cortexUrl: async () => null } },
    );
    expect(await run("on", "runner", LAUNCHER)).toEqual({
      ok: false,
      why: expect.stringContaining("isn't answering"),
    });
    expect(now).toMatchObject({ unit: "ExecStart=old --service", active: false, enabled: false, switches: OFF });
  });

  it("says so when what was there can't be put back", async () => {
    // It ran, with both parts off for the app's sake.
    const there = computer({ ...running(OFF), active: true }, { fails: "enable" });
    expect(await there.run("on", "runner", LAUNCHER)).toEqual({
      ok: false,
      why: expect.stringContaining("The background service didn't start again either: no bus"),
    });
    const held = computer({}, { mute: true, deps: { inUse: () => true } });
    expect(await held.run("on", "runner", LAUNCHER)).toEqual({
      ok: false,
      why: expect.stringContaining("still uses this computer's data"),
    });
  });

  it("is refused, changing nothing, where the computer would become another machine or an update is halfway", async () => {
    const cases: Array<[ReturnType<typeof computer>, string]> = [
      [computer({}, { service: { platform: "win32" } }), "no background service on win32"],
      [computer({}, { fails: "show-environment" }), "systemd doesn't answer"],
      [computer({}, { deps: { releases: null } }), "processor"],
      [computer({}, { deps: { updating: () => true } }), "being updated"],
      [computer({}, { service: { dataDir: "/home/u/elsewhere" } }), "isn't clear"],
      [computer({ unit: unitOf }, { installed: { runner: "/srv/other" } }), "/srv/other"],
      [computer({ unit: unitOf }, { installed: { cortex: "/srv/cortex" } }), "/srv/cortex"],
      [computer(running(ON)), "service runner off"],
    ];
    for (const [at, why] of cases) {
      const before = { ...at.now };
      expect(await at.run("can-on", "cortex")).toEqual({ ok: false, why: expect.stringContaining(why) });
      expect(await at.run("on", "cortex", LAUNCHER)).toEqual({ ok: false, why: expect.stringContaining(why) });
      expect(at.now).toEqual(before);
    }
    // A runner alone never opens the Cortex folder, so where the service has that doesn't matter.
    const runner = computer({ unit: unitOf, switches: OFF }, { installed: { cortex: "/srv/cortex" } });
    expect(await runner.run("can-on", "runner")).toEqual({ ok: true });
  });
});

describe("switching the service off", () => {
  it("stops it for good, leaves it installed, and returns once its data is free", async () => {
    let looks = 0;
    const { run, now } = computer(running(CORTEX_ON), { deps: { inUse: (dir) => dir === CORTEX && looks++ < 3 } });
    expect(await run("off")).toEqual({ ok: true });
    expect(looks).toBeGreaterThan(3);
    expect(now).toMatchObject({ unit: unitOf, active: false, enabled: false });
    expect(now.switches).toMatchObject({ runner: false, cortex: false });
  });

  it("is refused where the app couldn't go on, changing nothing", async () => {
    const cases: Array<[ReturnType<typeof computer>, string]> = [
      [computer(running(ON), { deps: { newer: (dir) => dir === HOME } }), "Update the app first"],
      [computer(running(ON), { deps: { updating: () => true } }), "being updated"],
      [computer({ ...running(ON), unit: 'ExecStart=x "--runner"' }), "earlier version"],
      // Without the service, the app would start another machine, or a Cortex without these boards.
      [computer(running(ON), { installed: { runner: "/srv/other" } }), "/srv/other"],
      [computer(running(CORTEX_ON), { installed: { cortex: "/srv/cortex" } }), "/srv/cortex"],
      // The app would ask its own port what runs, hear nothing and stop the service's work.
      [computer(running(ON), { installed: { port: "4500" } }), "another port (4500)"],
    ];
    for (const [at, why] of cases) {
      const before = { ...at.now };
      expect(await at.run("can-off")).toEqual({ ok: false, why: expect.stringContaining(why) });
      expect(await at.run("off")).toEqual({ ok: false, why: expect.stringContaining(why) });
      expect(at.now).toEqual(before);
    }
  });

  it("doesn't mind where the Cortex folder is that a runner alone never opens", async () => {
    const { run, now } = computer(running(ON), { installed: { cortex: "/srv/cortex" } });
    expect(await run("off")).toEqual({ ok: true });
    expect(now.active).toBe(false);
  });

  it("goes on as it was when it can't be stopped, holds on to its data, or began to update itself", async () => {
    let updating = false;
    const cases: Array<[ReturnType<typeof computer>, string]> = [
      [computer(running(CORTEX_ON), { fails: "disable" }), "no bus"],
      [computer(running(CORTEX_ON), { deps: { inUse: () => true } }), "still uses its data"],
      [
        computer(running(CORTEX_ON), { deps: { updating: () => updating }, onStop: () => (updating = true) }),
        "being updated",
      ],
    ];
    for (const [at, why] of cases) {
      expect(await at.run("off")).toEqual({ ok: false, why: expect.stringContaining(why) });
      expect(at.now).toMatchObject({ active: true, enabled: true, switches: CORTEX_ON });
    }
  });

  it("says so when it doesn't go on, and stays off when it can't be taken back", async () => {
    const stuck = computer(running(CORTEX_ON), { fails: "enable", deps: { inUse: () => true } });
    expect(await stuck.run("off")).toEqual({
      ok: false,
      why:
        "The background service was stopped, but something still uses its data. " +
        "The background service didn't start again either: no bus",
    });
    const off = computer({ unit: unitOf, switches: OFF }, { fails: "enable" });
    expect(await off.run("resume", "cortex")).toEqual({ ok: false, why: "systemd couldn't start it: no bus" });
    expect(off.now.switches).toEqual(OFF);
  });

  it("can be taken back, for an app whose own server didn't start", async () => {
    const { run, now } = computer(running(CORTEX_ON));
    await run("off");
    expect(await run("resume", "cortex")).toEqual({ ok: true });
    expect(now).toMatchObject({ active: true, enabled: true, switches: { cortex: true, now: [] } });
  });
});

describe.skipIf(process.platform !== "linux")("what is compared on a real computer", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), `${BRAND.id}-keep-`));
    // Every folder it works out is under this one.
    vi.stubEnv("HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  /** An installed service with these settings. */
  const install = (settings: Record<string, string>) => {
    const folder = join(home, ".config/systemd/user");
    mkdirSync(folder, { recursive: true });
    const lines = Object.entries(settings).map(([name, value]) => `Environment="${brandEnv(name)}=${value}"`);
    writeFileSync(join(folder, SYSTEMD_UNIT), ["[Service]", ...lines, 'ExecStart="x" "--service"', ""].join("\n"));
  };
  /** As the app asks: with its own runner's folder, and Cortex's where it was given one. */
  const asked = (over: NodeJS.ProcessEnv = {}) =>
    defaultDeps({ PATH: "/usr/bin", [brandEnv("HOME")]: join(home, `.${BRAND.id}-runner`), ...over });

  it("is the app's folders and the installed service's own", () => {
    const usual = {
      runner: join(home, `.${BRAND.id}-runner`),
      cortex: join(home, `.${BRAND.id}-cortex`),
      port: String(DEFAULT_RUNNER_PORT),
    };
    expect(asked()).toMatchObject({ app: usual, installed: null });
    install({});
    expect(asked()).toMatchObject({ app: usual, installed: usual });
    const moved = join(home, "data/cortex");
    install({ CORTEX_HOME: moved });
    expect(asked()).toMatchObject({ app: usual, installed: { ...usual, cortex: moved } });
    // An app that was given a folder isn't taken for the service.
    expect(asked({ [brandEnv("CORTEX_HOME")]: "/srv/app" })).toMatchObject({
      app: { cortex: "/srv/app" },
      installed: { cortex: moved },
    });
  });

  it("is where the service's runner listens, whatever the app was given", () => {
    install({ PORT: "4500" });
    expect(asked({ [brandEnv("PORT")]: "4400" })).toMatchObject({ app: { port: "4400" }, installed: { port: "4500" } });
  });

  it("is folders in full: the app's from where it was started, the service's from the user's home", () => {
    const names = { HOME: "data/runner", CORTEX_HOME: "data/cortex", BOARD_HOME: "data/board" };
    install(names);
    const from = (dir: string) => ({ runner: join(dir, "data/runner"), cortex: join(dir, "data/cortex") });
    const { service, app, installed } = asked(
      Object.fromEntries(Object.entries(names).map(([name, folder]) => [brandEnv(name), folder])),
    );
    expect(app).toMatchObject(from(process.cwd()));
    expect(installed).toMatchObject(from(home));
    // What goes in the unit.
    for (const [name, folder] of Object.entries(names)) {
      expect(service.env[brandEnv(name)]).toBe(join(process.cwd(), folder));
    }
  });

  it("leaves the libraries of an AppImage out of what the service and systemctl get", () => {
    vi.stubEnv("LD_LIBRARY_PATH", "/tmp/.mount/usr/lib");
    vi.stubEnv("PATH", process.env.PATH);
    const { service } = asked({
      APPDIR: "/tmp/.mount",
      LD_LIBRARY_PATH: "/tmp/.mount/usr/lib",
      PATH: "/tmp/.mount/usr/bin:/tmp/.mounted/bin:/usr/bin",
    });
    expect(service.env.PATH).toBe("/tmp/.mounted/bin:/usr/bin");
    expect([service.env.LD_LIBRARY_PATH, process.env.LD_LIBRARY_PATH]).toEqual([undefined, undefined]);
    expect(process.env.PATH).toBe("/tmp/.mounted/bin:/usr/bin");
  });

  it("links the user's command to the release, unless a program of theirs has the name", () => {
    const command = join(home, ".local/bin", SERVER_LAUNCHER_NAME);
    const { linkCommand } = asked();
    linkCommand();
    linkCommand();
    expect(readlinkSync(command)).toContain(join("current", "bin", SERVER_LAUNCHER_NAME));
    rmSync(command);
    writeFileSync(command, "mine");
    linkCommand();
    expect(lstatSync(command).isFile()).toBe(true);
  });
});
