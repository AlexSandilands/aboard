import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, CORTEX_SIGN_IN_FILE, SERVER_MOVED_FILE, SERVICE_SWITCHES_FILE, SYSTEMD_UNIT } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  forgetMovedServer,
  movedServer,
  serviceCortexUrl,
  serviceHolds,
  serviceRuns,
  serviceStopped,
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
      async () => states[asked++] ?? "deactivating",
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
