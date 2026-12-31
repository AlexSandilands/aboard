import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  CORTEX_SIGN_IN_FILE,
  LAUNCHD_LABEL,
  SERVER_MOVED_FILE,
  SERVICE_SWITCHES_FILE,
  SYSTEMD_UNIT,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  forgetMovedServer,
  movedServer,
  serviceCortexUrl,
  serviceHolds,
  serviceRuns,
  serviceLog,
  serviceStopped,
  startService,
  systemEnv,
} from "./service.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `${BRAND.id}-desktop-service-`));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const unit = (exec: string) => {
  const dir = join(home, ".config", "systemd", "user");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SYSTEMD_UNIT), `[Service]\nExecStart=${exec}\n`);
};
const plist = (...command: string[]) => {
  const dir = join(home, "Library", "LaunchAgents");
  mkdirSync(dir, { recursive: true });
  const words = command.map((word) => `    <string>${word}</string>`).join("\n");
  writeFileSync(join(dir, `${LAUNCHD_LABEL}.plist`), `<key>ProgramArguments</key>\n  <array>\n${words}\n  </array>\n`);
};
const switches = (text: string) => {
  const dir = join(home, `.${BRAND.id}-runner`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SERVICE_SWITCHES_FILE), text);
};
const runs = (part: "runner" | "cortex", platform: NodeJS.Platform = "linux") =>
  serviceRuns(part, { env: {}, home, platform });

describe("serviceRuns", () => {
  it("is for the part that is switched on in an installed service", () => {
    expect(runs("runner")).toBe(false);
    unit('"/opt/x" "--service"');
    // The defaults: the runner alone.
    expect(runs("runner")).toBe(true);
    expect(runs("cortex")).toBe(false);
    switches('{ "runner": false }');
    expect(runs("runner")).toBe(false);
    switches('{ "runner": true }');
    expect(runs("runner", "win32")).toBe(false);
  });

  it("finds the agent on a Mac, one from before it held both too", () => {
    expect(runs("runner", "darwin")).toBe(false);
    plist("/opt/x", "--service");
    expect([runs("runner", "darwin"), runs("cortex", "darwin")]).toEqual([true, false]);
    // Each system has its own place for it.
    expect(runs("runner", "linux")).toBe(false);
    switches('{ "cortex": true }');
    expect([runs("runner", "darwin"), runs("cortex", "darwin")]).toEqual([false, true]);
    switches('{ "runner": false }');
    expect(runs("runner", "darwin")).toBe(false);
    plist("/opt/x", "--runner");
    expect([runs("runner", "darwin"), runs("cortex", "darwin")]).toEqual([true, false]);
  });

  it("reads switches from when the service held the board server, without its part", () => {
    unit('"/opt/x" "--service"');
    switches('{ "runner": true, "server": true, "now": ["server"] }');
    expect(runs("runner")).toBe(true);
    expect(runs("cortex")).toBe(false);
  });

  it("is for the runner alone of a service from before it held both, and not for switches that can't be read", () => {
    switches('{ "cortex": true }');
    unit('"/opt/x" "--runner"');
    // Its runner runs, whatever the switches say: the app uses it rather than start a second on its port.
    expect(runs("runner")).toBe(true);
    expect(runs("cortex")).toBe(false);
    unit('"/opt/x" "--service"');
    switches("{ nonsense");
    expect(runs("runner")).toBe(false);
  });

  it("is for this computer's Cortex when it is switched on, and not for the runner inside it", () => {
    unit('"/opt/x" "--service"');
    switches('{ "runner": true, "cortex": true }');
    expect(runs("cortex")).toBe(true);
    // The runner runs inside the service's Cortex: not one the app could use alone for a Cortex elsewhere.
    expect(runs("runner")).toBe(false);
    switches('{ "runner": true }');
    expect(runs("cortex")).toBe(false);
    expect(runs("runner")).toBe(true);
  });
});

describe("serviceCortexUrl", () => {
  const files = () => ({ env: {}, home, platform: "linux" as const });
  const signIn = (text: string) => writeFileSync(join(home, `.${BRAND.id}-runner`, CORTEX_SIGN_IN_FILE), text);

  it("is the address of a Cortex that was moved here, while the service runs it", () => {
    unit('"/opt/x" "--service"');
    switches('{ "runner": true, "cortex": true }');
    // This computer's own, on loopback.
    expect(serviceCortexUrl(files())).toBeNull();
    signIn('{ "kind": "tailscale", "publicUrl": "https://here.example.ts.net/", "cookieSecret": "s" }');
    expect(serviceCortexUrl(files())).toBe("https://here.example.ts.net");
    // The runner inside it is the one the app uses, not one to start another beside.
    expect(runs("runner")).toBe(false);
    expect(serviceHolds("runner", files())).toBe(true);
    // The file stays when the Cortex is switched off.
    switches('{ "runner": true, "cortex": false }');
    expect(serviceCortexUrl(files())).toBeNull();
  });

  it("is nothing for local sign-in, or a file that can't be read", () => {
    unit('"/opt/x" "--service"');
    switches('{ "cortex": true }');
    for (const text of ['{ "kind": "local", "publicUrl": "http://127.0.0.1:4319" }', "{ nonsense", "null", "{}"]) {
      signIn(text);
      expect(serviceCortexUrl(files())).toBeNull();
    }
  });
});

describe("serviceStopped", () => {
  const until = async (states: string[], platform: NodeJS.Platform = "linux") => {
    let asked = 0;
    await serviceStopped(
      { env: {}, home, platform },
      async () => ({ code: 0, stdout: `${states[asked++] ?? "deactivating"}\n`, stderr: "" }),
      async () => {},
    );
    return asked;
  };

  it("waits for a service that is stopping, for a while, and for no other", async () => {
    // No service here, so there is nothing to ask about.
    expect(await until(["deactivating"])).toBe(0);
    unit('"/opt/x" "--service"');
    expect(await until(["active"])).toBe(1);
    expect(await until(["deactivating", "deactivating", "inactive"])).toBe(3);
    expect(await until(["deactivating"], "win32")).toBe(0);
    expect(await until([])).toBeLessThan(100);
  });
});

describe("the agent on a Mac", () => {
  const files = () => ({ env: {}, home, platform: "darwin" as const });
  const target = `gui/${process.getuid?.() ?? 0}/${LAUNCHD_LABEL}`;
  /** `launchctl` over an agent in one of these states after another; null is one that isn't loaded. */
  const launchctl = (states: Array<string | null>, { disabled = false, fails = "" } = {}) => {
    const did: string[] = [];
    let looks = 0;
    const run = async (command: string, args: string[]) => {
      const [verb] = args;
      if (verb === "print") {
        const state = states[Math.min(looks++, states.length - 1)];
        return { code: state === null ? 113 : 0, stdout: `x = {\n\tstate = ${state}\n}`, stderr: "" };
      }
      if (verb === "print-disabled") {
        const stdout = `\t"com.example.other" => disabled\n\t"${LAUNCHD_LABEL}" => ${disabled ? "disabled" : "enabled"}\n`;
        return { code: 0, stdout, stderr: "" };
      }
      did.push([command, ...args].join(" "));
      return verb === fails
        ? { code: 5, stdout: "", stderr: "Input/output error\n" }
        : { code: 0, stdout: "", stderr: "" };
    };
    return { run, did, looks: () => looks };
  };

  it("is waited for while it is switched off and still loaded", async () => {
    const wait = async (at: ReturnType<typeof launchctl>) => {
      await serviceStopped(files(), at.run, async () => {});
      return at.looks();
    };
    expect(await wait(launchctl(["running"], { disabled: true }))).toBe(0);
    plist("/opt/x", "--service");
    expect(await wait(launchctl(["running", "running", null], { disabled: true }))).toBe(3);
    // It runs on, whatever its switches say.
    expect(await wait(launchctl(["running"]))).toBe(1);
    expect(await wait(launchctl([null], { disabled: true }))).toBe(1);
  });

  it("is loaded when it isn't, started when it has ended, and left alone while it runs", async () => {
    plist("/opt/x", "--service");
    const path = join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    const off = launchctl([null]);
    expect(await startService(files(), off.run)).toBeNull();
    expect(off.did).toEqual([
      `launchctl enable ${target}`,
      `launchctl bootstrap ${target.split("/", 2).join("/")} ${path}`,
    ]);
    const ended = launchctl(["not running"]);
    expect(await startService(files(), ended.run)).toBeNull();
    expect(ended.did).toEqual([`launchctl kickstart ${target}`]);
    const running = launchctl(["running"]);
    expect(await startService(files(), running.run)).toBeNull();
    expect(running.did).toEqual([]);
    expect(await startService(files(), launchctl([null], { fails: "bootstrap" }).run)).toBe("Input/output error");
  });

  it("logs to a file", () => {
    expect(serviceLog(files())).toBe(join(home, `.${BRAND.id}-runner`, "logs", "runner.log"));
  });
});

describe("movedServer", () => {
  const files = () => ({ env: {}, home, platform: "linux" as const });
  const notice = (text: string) => {
    const dir = join(home, `.${BRAND.id}-runner`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SERVER_MOVED_FILE), text);
  };

  it("is where a server move took the service's Cortex, until the app forgets it", () => {
    expect(movedServer(files())).toBeNull();
    notice('{ "url": "https://board.example.com", "at": "2026-12-16T00:00:00.000Z" }');
    expect(movedServer(files())).toBe("https://board.example.com");
    forgetMovedServer(files());
    expect(movedServer(files())).toBeNull();
  });

  it("is nothing for a notice that can't be read", () => {
    notice("{ nonsense");
    expect(movedServer(files())).toBeNull();
    notice('{ "url": "not an address", "at": "" }');
    expect(movedServer(files())).toBeNull();
  });
});

it("asks systemctl without an AppImage's libraries and programs", () => {
  const mounted = { APPDIR: "/tmp/.mount", LD_LIBRARY_PATH: "/tmp/.mount/usr/lib", HOME: "/home/u" };
  expect(systemEnv({ ...mounted, PATH: "/tmp/.mount/usr/bin:/tmp/.mounted/bin:/usr/bin" })).toEqual({
    HOME: "/home/u",
    PATH: "/tmp/.mounted/bin:/usr/bin",
  });
  // Installed as a package, a library path is the user's own.
  const own = { LD_LIBRARY_PATH: "/opt/lib", PATH: "/usr/bin" };
  expect(systemEnv(own)).toEqual(own);
});
