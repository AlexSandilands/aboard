import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCHD_LABEL, SERVER_LAUNCHER_NAME, ServiceSwitches } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeUserPath, userPath } from "../fleet/runner/readiness.ts";
import { fakeLaunchd } from "../test/fakeLaunchd.ts";
import { RESTART_EXIT_CODE } from "../updates/trial.ts";
import { runServiceCommand, serviceRunning, type ServiceDeps } from "./cli.ts";
import { keepConnected, type KeepConnectedDeps } from "./keepConnected.ts";

// The switch on a Mac (keepConnected.test.ts has the rest of it, on Linux), against launchd's rules.

const HOME = "/Users/u/runner";
const PLIST = `/Users/u/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
const LAUNCHER = `/Users/u/.local/share/${SERVER_LAUNCHER_NAME}/current/bin/${SERVER_LAUNCHER_NAME}`;

function mac(
  options: Partial<Parameters<typeof fakeLaunchd>[0]> & { mute?: boolean; deps?: Partial<KeepConnectedDeps> } = {},
) {
  const files = new Map<string, string>();
  const trouble = { mute: options.mute ?? false, inUse: () => false };
  let switches = ServiceSwitches.parse({});
  const readFile = (path: string) => files.get(path) ?? null;
  // Read at each call, so a test can have it fail from some point on.
  const launchdOptions = { ...options, readFile, plist: PLIST };
  const launchd = fakeLaunchd(launchdOptions);
  const answers = () => launchd.running() && !trouble.mute;
  const service: ServiceDeps = {
    platform: "darwin",
    env: { PATH: "/usr/bin" },
    userHome: "/Users/u",
    uid: 501,
    user: "u",
    serverCommand: [LAUNCHER],
    dataDir: HOME,
    run: (command, args) => {
      if (command !== "launchctl") throw new Error(`a Mac has no ${command}`);
      return launchd.launchctl(args);
    },
    writeFile: (path, contents) => void files.set(path, contents),
    mkdir: () => {},
    removeFile: (path) => void files.delete(path),
    exists: (path) => files.has(path),
    readFile,
    runnerUrl: async () => (answers() && (switches.runner || switches.cortex) ? "http://127.0.0.1:4400" : null),
    runnerPid: async () => (answers() ? 100 : null),
    cortexUrl: async () => (answers() && switches.cortex ? "http://127.0.0.1:4319" : null),
    update: () => null,
    switches: () => switches,
    setSwitches: (next) => (switches = next),
    sleep: async (ms) => void vi.setSystemTime(Date.now() + ms),
    out: () => {},
  };
  const app = { runner: HOME, cortex: "/Users/u/cortex", port: "4400" };
  const deps = (): KeepConnectedDeps => ({
    service,
    app,
    installed: files.has(PLIST) ? app : null,
    releases: {
      root: "/",
      platform: "darwin-arm64",
      nameOf: (version) => version,
      fetch: async () => {},
      pointAt: () => {},
      keepOnly: () => {},
    },
    current: async () => null,
    linkCommand: () => {},
    updating: () => false,
    newer: () => false,
    inUse: () => trouble.inUse(),
    userPath: async () => "/usr/bin:/opt/homebrew/bin",
    ...options.deps,
  });
  return {
    launchd,
    launchdOptions,
    trouble,
    service,
    plist: () => files.get(PLIST) ?? null,
    switches: () => switches,
    run: (...args: string[]) => keepConnected(args, deps()),
  };
}

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("the switch on a Mac", () => {
  it("installs the agent, which runs now and at each login", async () => {
    const { run, launchd, plist, switches } = mac();
    expect(await run("on", "cortex", LAUNCHER)).toEqual({ ok: true });
    expect(plist()).toContain(`<string>${LAUNCHER}</string>`);
    expect(plist()).toContain("/opt/homebrew/bin");
    expect([launchd.running(), switches().cortex]).toEqual([true, true]);
    launchd.loginAgain();
    expect(launchd.running()).toBe(true);
  });

  it("stops it for good, once its servers have closed, and leaves it installed", async () => {
    const { run, launchd, plist, switches } = mac({ closeMs: 20_000 });
    await run("on", "cortex", LAUNCHER);
    const from = Date.now();
    expect(await run("off")).toEqual({ ok: true });
    expect(Date.now() - from).toBeGreaterThanOrEqual(20_000);
    expect([launchd.loaded(), launchd.killed()]).toEqual([false, false]);
    expect(plist()).not.toBeNull();
    expect(switches()).toMatchObject({ runner: false, cortex: false });
    // launchd loads whatever is in the folder at login, unless it is disabled.
    launchd.loginAgain();
    expect(launchd.loaded()).toBe(false);
  });

  it("goes on again after it was off, by the app, by resuming it and by the install script", async () => {
    const again: Array<(at: ReturnType<typeof mac>) => Promise<unknown>> = [
      (at) => at.run("on", "runner", LAUNCHER),
      (at) => at.run("resume", "runner"),
      (at) => {
        at.service.setSwitches(ServiceSwitches.parse({}));
        return runServiceCommand(["install"], at.service);
      },
    ];
    for (const turnOn of again) {
      const at = mac({ closeMs: 3000 });
      await at.run("on", "runner", LAUNCHER);
      await at.run("off");
      expect(at.launchd.running()).toBe(false);
      await turnOn(at);
      expect([at.launchd.running(), at.switches().runner]).toEqual([true, true]);
      at.launchd.loginAgain();
      expect(at.launchd.running()).toBe(true);
    }
  });

  it("replaces an agent that takes long to stop", async () => {
    const { run, launchd, service } = mac({ closeMs: 15_000 });
    await run("on", "runner", LAUNCHER);
    expect(await runServiceCommand(["install"], service)).toBe(0);
    expect([launchd.running(), launchd.starts()]).toEqual([true, 2]);
  });

  it("leaves nothing behind when the first install fails", async () => {
    for (const trouble of [{ fails: "bootstrap" }, { fails: "enable" }, { mute: true }]) {
      const { run, launchd, plist, switches } = mac(trouble);
      expect((await run("on", "cortex", LAUNCHER)).ok).toBe(false);
      expect([launchd.loaded(), plist(), switches()]).toEqual([false, null, ServiceSwitches.parse({})]);
    }
  });

  it("puts back the agent that ran when the new one never answers", async () => {
    const at = mac({ closeMs: 3000 });
    await at.run("on", "runner", LAUNCHER);
    // Installed with both parts off, and running all the same.
    const off = ServiceSwitches.parse({ runner: false });
    at.service.setSwitches(off);
    const before = at.plist();
    at.trouble.mute = true;
    expect(await at.run("on", "runner", "/elsewhere/server")).toEqual({
      ok: false,
      why: expect.stringContaining("isn't answering"),
    });
    expect([at.plist(), at.switches(), at.launchd.running()]).toEqual([before, off, true]);
  });

  it("goes on as it was when launchd can't stop it, or something holds on to its data", async () => {
    const stuck = mac();
    await stuck.run("on", "cortex", LAUNCHER);
    const on = stuck.switches();
    for (const verb of ["disable", "bootout"]) {
      stuck.launchdOptions.fails = verb;
      expect(await stuck.run("off")).toEqual({ ok: false, why: "launchd couldn't stop it: no answer" });
      expect([stuck.launchd.running(), stuck.launchd.disabled(), stuck.switches()]).toEqual([true, false, on]);
    }
    const held = mac();
    await held.run("on", "cortex", LAUNCHER);
    held.trouble.inUse = () => true;
    expect(await held.run("off")).toEqual({ ok: false, why: expect.stringContaining("still uses its data") });
    expect([held.launchd.running(), held.launchd.disabled(), held.switches()]).toEqual([true, false, on]);
  });

  it("says so when it doesn't go on", async () => {
    const at = mac();
    await at.run("on", "runner", LAUNCHER);
    at.trouble.inUse = () => true;
    at.launchdOptions.fails = "bootstrap";
    expect(await at.run("off")).toEqual({
      ok: false,
      why: expect.stringContaining("The background service didn't start again either: no answer"),
    });
    expect(await at.run("resume", "runner")).toEqual({ ok: false, why: "launchd couldn't start it: no answer" });
  });

  it("is refused while nobody is logged in at the Mac", async () => {
    const { run, plist } = mac({ noSession: true });
    expect(await run("can-on", "runner")).toEqual({ ok: false, why: expect.stringContaining("no desktop session") });
    expect(plist()).toBeNull();
  });
});

describe("an agent that ends by itself", () => {
  it("is started again after an update, and stays off when it is switched off meanwhile", async () => {
    const { run, launchd, service } = mac();
    await run("on", "cortex", LAUNCHER);
    later(60_000);
    launchd.exits(RESTART_EXIT_CODE);
    expect(launchd.running()).toBe(true);
    // Twice in a row, launchd waits a little.
    launchd.exits(RESTART_EXIT_CODE);
    expect([launchd.running(), serviceRunning(service)]).toEqual([false, true]);
    later(10_000);
    expect(launchd.running()).toBe(true);
    launchd.exits(RESTART_EXIT_CODE);
    expect(await run("off")).toEqual({ ok: true });
    later(60_000);
    expect(launchd.loaded()).toBe(false);
  });

  it("isn't after a clean exit, and starts when it is switched on", async () => {
    const { run, launchd } = mac();
    await run("on", "runner", LAUNCHER);
    launchd.exits(0);
    later(60_000);
    expect([launchd.loaded(), launchd.running()]).toEqual([true, false]);
    expect(await run("resume", "runner")).toEqual({ ok: true });
    expect(launchd.running()).toBe(true);
  });
});

// A Mac's shell is zsh, but not every computer that runs the tests has it; bash has a file only it reads at login too.
const STARTUP_FILES = [
  ["/bin/zsh", ".zprofile"],
  ["/bin/zsh", ".zshrc"],
  ["/bin/bash", ".bash_profile"],
] as const;

describe.skipIf(process.platform === "win32")("the PATH, whichever of the app and the service runs the servers", () => {
  it.each(STARTUP_FILES.filter(([shell]) => existsSync(shell)))("has what %s puts on it in %s", async (shell, file) => {
    const home = mkdtempSync(join(tmpdir(), "terminal-path-"));
    try {
      const tools = join(home, "tools");
      const cli = "agent-of-the-terminal";
      mkdirSync(tools);
      writeFileSync(join(home, file), `echo hello\nexport PATH="${tools}:$PATH"\n`);
      writeFileSync(join(tools, cli), "#!/bin/sh\necho found\n");
      chmodSync(join(tools, cli), 0o755);
      const find = (path: string) =>
        execFileSync(cli, { env: { HOME: home, PATH: path }, encoding: "utf8", stdio: "pipe" });
      const opened = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
      expect(() => find(opened.PATH)).toThrow("ENOENT");

      // Switched on: the service's.
      const { run, plist } = mac({ deps: { userPath: () => userPath({ env: opened, shell }) } });
      expect(await run("on", "cortex", LAUNCHER)).toEqual({ ok: true });
      const written = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(plist() ?? "")?.[1];
      expect(find(written ?? "")).toBe("found\n");

      // Switched off: that of the server the app starts.
      const env: NodeJS.ProcessEnv = { ...opened };
      await takeUserPath(env, { platform: "darwin", shell });
      expect(find(env.PATH ?? "")).toBe("found\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
