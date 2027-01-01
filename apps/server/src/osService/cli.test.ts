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
});
