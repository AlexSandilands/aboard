import { BRAND, LAUNCHD_LABEL, SYSTEMD_UNIT, ServiceSwitches, brandEnv } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { runServiceCommand, runnerIsServices, type ServiceDeps } from "./cli.ts";
import { launchdPlist, serviceEnvironment, systemdUnit } from "./definitions.ts";
import { ofInstalledService, withServiceSettings } from "./installedService.ts";

const LAUNCHER = `/opt/runner/current/bin/${BRAND.id}-server`;

/** A fake OS: records commands and files, answers commands from `answers`. */
function fakeDeps(
  overrides: Partial<ServiceDeps> & {
    answers?: Record<string, { status?: number; stdout?: string; stderr?: string }>;
  } = {},
) {
  const { answers = {}, ...rest } = overrides;
  const files = new Map<string, string>();
  const commands: string[] = [];
  const lines: string[] = [];
  // The runner answers once the service has been started, the local Cortex once it is switched on there too.
  let started = false;
  let switches = ServiceSwitches.parse({});
  const deps: ServiceDeps = {
    platform: "linux",
    env: { PATH: "/usr/bin:/home/u/.local/bin", [brandEnv("PORT")]: "4400", [brandEnv("TOKEN")]: "secret" },
    userHome: "/home/u",
    uid: 501,
    user: "u",
    serverCommand: [LAUNCHER],
    dataDir: `/home/u/.${BRAND.id}`,
    run: (command, args) => {
      const line = [command, ...args].join(" ");
      commands.push(line);
      if (/^systemctl --user restart|^launchctl bootstrap/.test(line)) started = true;
      const answer = Object.entries(answers).find(([prefix]) => line.startsWith(prefix))?.[1];
      return { status: answer?.status ?? 0, stdout: answer?.stdout ?? "", stderr: answer?.stderr ?? "" };
    },
    writeFile: (path, contents) => files.set(path, contents),
    mkdir: () => {},
    removeFile: (path) => files.delete(path),
    exists: (path) => files.has(path),
    readFile: (path) => files.get(path) ?? null,
    runnerUrl: async () => (started ? "http://127.0.0.1:4400" : null),
    runnerPid: async () => (started ? 100 : null),
    update: () => null,
    cortexUrl: async () => (started && switches.cortex ? "http://127.0.0.1:4319" : null),
    switches: () => switches,
    setSwitches: (next) => (switches = next),
    sleep: async () => {},
    out: (line) => lines.push(line),
    ...rest,
  };
  return { deps, files, commands, lines };
}

const unitPath = `/home/u/.config/systemd/user/${SYSTEMD_UNIT}`;

describe("service definitions", () => {
  const spec = {
    command: ['/opt/my "runner"/bin/x', "--service"],
    environment: { PATH: "/usr/bin:/a%b" },
    logFile: "/home/u/logs/runner.log",
  };

  it("writes a systemd user unit with quoted words and escaped specifiers", () => {
    const unit = systemdUnit(spec, "/home/u/.config");
    expect(unit.path).toBe(unitPath);
    expect(unit.contents).toContain(`ExecStart="/opt/my \\"runner\\"/bin/x" "--service"`);
    // systemd expands $ in ExecStart, not in Environment.
    const dollar = systemdUnit({ ...spec, command: ["/opt/$HOME/x"], environment: { A: "$b" } }, "/c");
    expect(dollar.contents).toContain(`ExecStart="/opt/$$HOME/x"`);
    expect(dollar.contents).toContain(`Environment="A=$b"`);
    expect(unit.contents).toContain(`Environment="PATH=/usr/bin:/a%%b"`);
    expect(unit.contents).toContain("WantedBy=default.target");
  });

  it("writes a launchd agent with escaped strings", () => {
    const plist = launchdPlist({ ...spec, command: ["/opt/a&b/x", "--service"] }, "/Users/u");
    expect(plist.path).toBe(`/Users/u/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
    expect(plist.contents).toContain("<string>/opt/a&amp;b/x</string>");
    expect(plist.contents).toContain("<key>RunAtLoad</key>");
    expect(plist.contents).toContain("<string>/home/u/logs/runner.log</string>");
  });
});

describe("the settings in a service file", () => {
  it("read back as they were written", () => {
    const environment = { PATH: "/usr/bin:/a%b", [brandEnv("HOME")]: '/home/u/my "runner" & <co>\\x', A: "b=c" };
    const spec = { command: ["/opt/x", "--service"], environment, logFile: "/l" };
    expect(serviceEnvironment(systemdUnit(spec, "/c").contents)).toEqual(environment);
    expect(serviceEnvironment(launchdPlist(spec, "/Users/u").contents)).toEqual(environment);
    expect(serviceEnvironment("[Service]\n")).toEqual({});
  });

  it.runIf(process.platform === "linux")(
    "keep the runner's folder and port for a shell that has none, and give way to one that does",
    () => {
      const config = mkdtempSync(join(tmpdir(), `${BRAND.id}-service-`));
      onTestFinished(() => rmSync(config, { recursive: true, force: true }));
      const bare = { PATH: "/shell", XDG_CONFIG_HOME: config };
      expect(withServiceSettings(bare)).toEqual(bare);
      const [home, port] = [brandEnv("HOME"), brandEnv("PORT")];
      const environment = {
        PATH: "/service",
        [home]: join(config, "mine"),
        [port]: "4555",
        [brandEnv("SERVICE")]: "1",
      };
      const unit = systemdUnit({ command: ["/opt/x"], environment, logFile: "/l" }, config);
      mkdirSync(dirname(unit.path), { recursive: true });
      writeFileSync(unit.path, unit.contents);
      expect(withServiceSettings(bare)).toEqual({ ...bare, [home]: join(config, "mine"), [port]: "4555" });
      expect(withServiceSettings({ ...bare, [port]: "4600" })[port]).toBe("4600");
      // What is about the service itself is never about the runner another shell names, by its folder or its port.
      const other = { ...bare, [home]: join(config, "other"), [port]: "4600" };
      expect(withServiceSettings(other)).toEqual(other);
      expect(ofInstalledService(other)).toEqual({ ...bare, [home]: join(config, "mine"), [port]: "4555" });
      const usual = systemdUnit({ command: ["/opt/x"], environment: { PATH: "/service" }, logFile: "/l" }, config);
      writeFileSync(usual.path, usual.contents);
      expect(ofInstalledService(other)).toEqual(bare);
      rmSync(usual.path);
      expect(ofInstalledService(other)).toEqual(other);
    },
  );
});

describe("whose the runner that answers is", () => {
  const active = { "systemctl --user is-active": { stdout: "active" }, "launchctl print": { stdout: "\tpid = 100\n" } };
  const mainPid = (stdout: string) => ({ ...active, "systemctl --user show": { stdout } });
  const whose = (deps: Partial<Parameters<typeof fakeDeps>[0]>) => runnerIsServices(fakeDeps(deps).deps);

  it("is told by its process, as the service runs on without a runner of its own", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const answers = mainPid("100\n");
      expect(await whose({ platform, answers, runnerPid: async () => 100 })).toBe(true);
      expect(await whose({ platform, answers, runnerPid: async () => 200 })).toBe(false);
    }
    expect(await whose({ runnerPid: async () => 100 })).toBe(false);
  });

  it("goes by the switches when the OS doesn't say which process the service is", async () => {
    const at = { answers: mainPid("0\n"), runnerPid: async () => 100 };
    expect(await whose(at)).toBe(true);
    expect(await whose({ ...at, switches: () => ServiceSwitches.parse({ runner: false }) })).toBe(false);
  });
});

describe("service install", () => {
  it("installs a systemd unit that runs the launcher as a runner, turns on linger and waits for it", async () => {
    const { deps, files, commands, lines } = fakeDeps({ answers: { "loginctl show-user": { stdout: "no\n" } } });
    expect(await runServiceCommand(["install"], deps)).toBe(0);
    const unit = files.get(unitPath) ?? "";
    expect(unit).toContain(`ExecStart="${LAUNCHER}" "--service"`);
    expect(unit).toContain(`Environment="PATH=/usr/bin:/home/u/.local/bin"`);
    expect(unit).toContain(`Environment="${brandEnv("PORT")}=4400"`);
    // A token is never written into the unit.
    expect(unit).not.toContain("secret");
    expect(commands).toEqual([
      "systemctl --user daemon-reload",
      `systemctl --user enable ${SYSTEMD_UNIT}`,
      `systemctl --user restart ${SYSTEMD_UNIT}`,
      "loginctl show-user u --property=Linger --value",
      "loginctl enable-linger u",
    ]);
    expect(lines.at(-1)).toContain("running at http://127.0.0.1:4400");
  });

  it("says how to turn linger on when it can't", async () => {
    const { deps, lines } = fakeDeps({
      answers: {
        "loginctl show-user": { stdout: "no" },
        "loginctl enable-linger": { status: 1, stderr: "Access denied" },
      },
    });
    expect(await runServiceCommand(["install"], deps)).toBe(0);
    expect(lines.join("\n")).toContain("sudo loginctl enable-linger u");
  });

  it("fails with systemctl's message, and when the runner never answers", async () => {
    const failing = fakeDeps({
      answers: { "systemctl --user enable": { status: 1, stderr: "Failed to connect to bus" } },
    });
    expect(await runServiceCommand(["install"], failing.deps)).toBe(1);
    expect(failing.lines.at(-1)).toContain("Failed to connect to bus");
    expect(failing.files.size).toBe(0);
    // Enabled before the failure, so disabled again.
    expect(failing.commands.slice(2)).toEqual([
      `systemctl --user disable ${SYSTEMD_UNIT}`,
      "systemctl --user daemon-reload",
    ]);

    const silent = fakeDeps({ answers: { "loginctl show-user": { stdout: "yes" } }, runnerUrl: async () => null });
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => (now += 5000);
    try {
      expect(await runServiceCommand(["install"], silent.deps)).toBe(1);
    } finally {
      Date.now = realNow;
    }
    expect(silent.lines.at(-1)).toContain(`journalctl --user -u ${SYSTEMD_UNIT}`);
  });

  it("puts the previous unit back when a reinstall fails", async () => {
    const { deps, files, commands, lines } = fakeDeps({
      answers: { "systemctl --user enable": { status: 1, stderr: "Unit is masked" } },
    });
    files.set(unitPath, "the old unit");
    expect(await runServiceCommand(["install"], deps)).toBe(1);
    expect(files.get(unitPath)).toBe("the old unit");
    expect(commands.slice(-2)).toEqual(["systemctl --user daemon-reload", `systemctl --user restart ${SYSTEMD_UNIT}`]);
    expect(lines.at(-1)).toContain("the previous service was put back");
  });

  it("says when the previous service was put back but didn't start", async () => {
    const { deps, files, lines } = fakeDeps({
      answers: { "systemctl --user restart": { status: 1, stderr: "Job failed" } },
    });
    files.set(unitPath, "the old unit");
    // The restart fails both for the new unit and for the old one put back.
    expect(await runServiceCommand(["install"], deps)).toBe(1);
    expect(files.get(unitPath)).toBe("the old unit");
    expect(lines.at(-1)).toContain("didn't start again");
  });

  it("refuses to install with the local Cortex while a Cortex started by hand holds its port", async () => {
    const byHand = fakeDeps({ cortexUrl: async () => "http://127.0.0.1:4319" });
    expect(await runServiceCommand(["install", "--cortex"], byHand.deps)).toBe(1);
    expect(byHand.files.size).toBe(0);
    expect(byHand.lines.at(-1)).toContain("A Cortex is already running at http://127.0.0.1:4319");

    // The service runs the runner alone: the Cortex that answers isn't its.
    const runnerOnly = fakeDeps({
      cortexUrl: async () => "http://127.0.0.1:4319",
      answers: { "systemctl --user is-active": { stdout: "active\n" }, "loginctl show-user": { stdout: "yes" } },
    });
    expect(await runServiceCommand(["install", "--cortex"], runnerOnly.deps)).toBe(1);
    expect(runnerOnly.files.size).toBe(0);
    expect(runnerOnly.deps.switches().cortex).toBe(false);
    expect(runnerOnly.lines.at(-1)).toContain("A Cortex is already running at http://127.0.0.1:4319");

    // The service's own, switched on there: reinstalled over.
    const own = fakeDeps({
      cortexUrl: async () => "http://127.0.0.1:4319",
      answers: { "systemctl --user is-active": { stdout: "active\n" }, "loginctl show-user": { stdout: "yes" } },
    });
    own.deps.setSwitches({ ...own.deps.switches(), cortex: true });
    expect(await runServiceCommand(["install", "--cortex"], own.deps)).toBe(0);
  });

  it("refuses while a runner started by hand holds the port, but reinstalls over the service's own", async () => {
    const byHand = fakeDeps({ runnerUrl: async () => "http://127.0.0.1:4400" });
    expect(await runServiceCommand(["install"], byHand.deps)).toBe(1);
    expect(byHand.files.size).toBe(0);
    expect(byHand.lines.at(-1)).toContain("already running at http://127.0.0.1:4400");

    const service = fakeDeps({
      runnerUrl: async () => "http://127.0.0.1:4400",
      answers: { "systemctl --user is-active": { stdout: "active\n" }, "loginctl show-user": { stdout: "yes" } },
    });
    expect(await runServiceCommand(["install"], service.deps)).toBe(0);
  });

  it("refuses without a command to start, as when run from source", async () => {
    const { deps, files, lines } = fakeDeps({ serverCommand: null });
    expect(await runServiceCommand(["install"], deps)).toBe(1);
    expect(files.size).toBe(0);
    expect(lines.at(-1)).toContain(`bin/${BRAND.id}-server`);
  });

  it("only prints what it would do with --dry-run", async () => {
    const { deps, files, commands, lines } = fakeDeps();
    expect(await runServiceCommand(["install", "--dry-run"], deps)).toBe(0);
    expect(files.size).toBe(0);
    expect(commands).toEqual([]);
    expect(lines.join("\n")).toContain(`ExecStart="${LAUNCHER}" "--service"`);
  });

  it("bootstraps a launchd agent on macOS", async () => {
    const { deps, files, commands } = fakeDeps({
      platform: "darwin",
      userHome: "/Users/u",
      // Booted out at once: no agent left to print.
      answers: { [`launchctl print gui/501/${LAUNCHD_LABEL}`]: { status: 113 } },
    });
    expect(await runServiceCommand(["install"], deps)).toBe(0);
    const path = `/Users/u/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
    expect(files.get(path)).toContain(`<string>${LAUNCHER}</string>`);
    expect(commands).toEqual([
      "launchctl print gui/501",
      `launchctl bootout gui/501/${LAUNCHD_LABEL}`,
      `launchctl print gui/501/${LAUNCHD_LABEL}`,
      `launchctl enable gui/501/${LAUNCHD_LABEL}`,
      `launchctl bootstrap gui/501 ${path}`,
    ]);
  });

  it("explains that a LaunchAgent needs a desktop login when the Mac has none", async () => {
    const { deps, files, lines } = fakeDeps({
      platform: "darwin",
      userHome: "/Users/u",
      answers: { "launchctl print gui/501": { status: 113, stderr: "Could not find domain" } },
    });
    expect(await runServiceCommand(["install"], deps)).toBe(1);
    expect(files.size).toBe(0);
    expect(lines.at(-1)).toContain("no desktop session");
  });

  it("has no service on Windows", async () => {
    const { deps, lines } = fakeDeps({ platform: "win32" });
    expect(await runServiceCommand(["install"], deps)).toBe(1);
    expect(lines[0]).toContain("--runner");
    expect(lines[0]).toContain("--cortex");
  });

  it("switches on this computer's Cortex with --cortex, and waits for it and the runner inside it", async () => {
    const { deps, files, lines } = fakeDeps({ answers: { "loginctl show-user": { stdout: "yes" } } });
    expect(await runServiceCommand(["install", "--cortex"], deps)).toBe(0);
    expect(deps.switches()).toMatchObject({ cortex: true, runner: true });
    expect(files.get(unitPath)).toContain(`"--service"`);
    expect(lines).toContain(`The ${BRAND.name} local Cortex is running at http://127.0.0.1:4319.`);
    expect(lines).toContain(`The ${BRAND.name} runner is running at http://127.0.0.1:4400, inside the local Cortex.`);
  });

  it("switches nothing with --cortex and --dry-run", async () => {
    const { deps, files, lines } = fakeDeps();
    expect(await runServiceCommand(["install", "--cortex", "--dry-run"], deps)).toBe(0);
    expect(deps.switches().cortex).toBe(false);
    expect(files.size).toBe(0);
    expect(lines[0]).toContain("Would switch on the local Cortex");
  });
});

describe("service uninstall and status", () => {
  it("stops and removes the unit, keeping linger and the data dir", async () => {
    const { deps, files, commands, lines } = fakeDeps({ answers: { "loginctl show-user": { stdout: "yes" } } });
    files.set(unitPath, "unit");
    expect(await runServiceCommand(["uninstall"], deps)).toBe(0);
    expect(files.has(unitPath)).toBe(false);
    expect(commands.slice(0, 2)).toEqual([
      `systemctl --user disable --now ${SYSTEMD_UNIT}`,
      "systemctl --user daemon-reload",
    ]);
    expect(lines.join("\n")).toContain("disable-linger");
  });

  it("reports the unit, linger and whether the runner answers", async () => {
    const { deps, files, lines } = fakeDeps({
      runnerUrl: async () => "http://127.0.0.1:4400",
      answers: {
        "systemctl --user is-active": { stdout: "active\n" },
        "systemctl --user is-enabled": { stdout: "enabled\n" },
        "loginctl show-user": { stdout: "yes" },
      },
    });
    expect(await runServiceCommand(["status"], deps)).toBe(1);
    expect(lines[0]).toBe("Service: not installed");
    files.set(unitPath, "unit");
    lines.length = 0;
    expect(await runServiceCommand(["status"], deps)).toBe(0);
    expect(lines).toEqual([
      `Service: ${unitPath}`,
      "systemd: active, enabled",
      "Linger: on",
      "Runner: switched on, answering at http://127.0.0.1:4400",
      "Local Cortex: switched off, not answering",
    ]);
  });

  it("reports the runner as inside the local Cortex while that is on", async () => {
    const { deps, files, lines } = fakeDeps({
      runnerUrl: async () => "http://127.0.0.1:4400",
      cortexUrl: async () => null,
      answers: { "systemctl --user is-active": { stdout: "active\n" }, "loginctl show-user": { stdout: "yes" } },
    });
    files.set(unitPath, "unit");
    deps.setSwitches({ ...deps.switches(), cortex: true });
    expect(await runServiceCommand(["status"], deps)).toBe(1);
    expect(lines).toContain("Runner: inside the local Cortex, answering at http://127.0.0.1:4400");
    expect(lines).toContain("Local Cortex: switched on, not answering");
  });

  it("rejects unknown commands and flags", async () => {
    expect(await runServiceCommand([], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["restart"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["status", "--dry-run"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["cortex"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["cortex", "on", "--now"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["cortex", "on", "--dry-run"], fakeDeps().deps)).toBe(2);
    // The old board server's part is gone.
    expect(await runServiceCommand(["server", "on"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["status", "--cortex"], fakeDeps().deps)).toBe(2);
    expect(await runServiceCommand(["cortex", "on", "--cortex"], fakeDeps().deps)).toBe(2);
  });
});

describe("switching the parts of the service", () => {
  const running = { "systemctl --user is-active": { stdout: "active\n" } };

  it("switches each part on and off in the running service, with an --now of its own", async () => {
    const { deps, files, commands } = fakeDeps({
      answers: running,
      cortexUrl: async () => (deps.switches().cortex ? "http://127.0.0.1:4319" : null),
    });
    files.set(unitPath, `ExecStart="${LAUNCHER}" "--service"`);
    expect(await runServiceCommand(["cortex", "on"], deps)).toBe(0);
    expect(deps.switches()).toEqual({ runner: true, cortex: true, now: [] });
    expect(await runServiceCommand(["cortex", "off", "--now"], deps)).toBe(0);
    expect(deps.switches()).toEqual({ runner: true, cortex: false, now: ["cortex"] });
    // Each part's is its own.
    await runServiceCommand(["runner", "off", "--now"], deps);
    expect(deps.switches()).toEqual({ runner: false, cortex: false, now: ["cortex", "runner"] });
    await runServiceCommand(["cortex", "on"], deps);
    expect(deps.switches()).toEqual({ runner: false, cortex: true, now: ["runner"] });
    // It follows the file: the service is never restarted, which would end the other part's runs.
    expect(commands.filter((command) => !command.includes("is-active"))).toEqual([]);
  });

  it("says that one switched off waits for its runs, and how not to", async () => {
    const { deps, files, lines } = fakeDeps({ answers: running, runnerUrl: async () => "http://127.0.0.1:4400" });
    files.set(unitPath, `ExecStart="${LAUNCHER}" "--service"`);
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => (now += 5000);
    try {
      expect(await runServiceCommand(["runner", "off"], deps)).toBe(0);
    } finally {
      Date.now = realNow;
    }
    expect(lines.at(-1)).toContain("service runner off --now");
  });

  it("keeps the choice for a service that isn't there yet, and says when the installed one is too old for it", async () => {
    const none = fakeDeps();
    expect(await runServiceCommand(["cortex", "on"], none.deps)).toBe(0);
    expect(none.deps.switches().cortex).toBe(true);
    expect(none.lines.at(-1)).toContain("service install");

    const old = fakeDeps({ answers: running });
    old.files.set(unitPath, `ExecStart="${LAUNCHER}" "--runner"`);
    expect(await runServiceCommand(["cortex", "on"], old.deps)).toBe(1);
    expect(old.lines.at(-1)).toContain("Install it again");
  });

  it("doesn't take the app's own local Cortex for the service's", async () => {
    const { deps, files, lines } = fakeDeps({ answers: running, cortexUrl: async () => "http://127.0.0.1:4319" });
    files.set(unitPath, `ExecStart="${LAUNCHER}" "--service"`);
    expect(await runServiceCommand(["cortex", "on"], deps)).toBe(0);
    expect(lines.at(-1)).toContain("Another local Cortex is running at http://127.0.0.1:4319");
  });

  it("switches this computer's Cortex on and off, and the runner with it", async () => {
    const { deps, files, lines } = fakeDeps({
      answers: running,
      cortexUrl: async () => (deps.switches().cortex ? "http://127.0.0.1:4319" : null),
    });
    files.set(unitPath, `ExecStart="${LAUNCHER}" "--service"`);
    expect(await runServiceCommand(["cortex", "on"], deps)).toBe(0);
    expect(deps.switches().cortex).toBe(true);
    expect(lines.at(-1)).toBe("The local Cortex is running at http://127.0.0.1:4319.");
    // The runner's switch is kept, but says it is moot while Cortex holds the runner.
    expect(await runServiceCommand(["runner", "off"], deps)).toBe(0);
    expect(deps.switches()).toMatchObject({ runner: false, cortex: true });
    expect(lines.at(-1)).toContain("inside the local Cortex");
    expect(await runServiceCommand(["cortex", "off"], deps)).toBe(0);
    expect(deps.switches().cortex).toBe(false);
  });
});
