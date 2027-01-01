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
import { forgetMovedServer, movedServer, serviceCortexUrl, serviceHolds, serviceRuns } from "./service.ts";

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

describe("serviceRuns", () => {
  it("is for the part its file and its switches have on, in files of older versions too", () => {
    const rows: Array<[flag: "--service" | "--runner" | null, switched: string | null, on: string[]]> = [
      [null, '{ "runner": true, "cortex": true }', []],
      // The defaults: the runner alone.
      ["--service", null, ["runner"]],
      ["--service", '{ "runner": false }', []],
      ["--service", '{ "cortex": true }', ["cortex"]],
      // The runner inside the service's Cortex isn't one the app could use alone.
      ["--service", '{ "runner": true, "cortex": true }', ["cortex"]],
      // From when the service held the board server.
      ["--service", '{ "runner": true, "server": true, "now": ["server"] }', ["runner"]],
      ["--service", "{ nonsense", []],
      // From before it held both: its runner runs, whatever the switches say, and a second would fight it for the port.
      ["--runner", '{ "runner": false, "cortex": true }', ["runner"]],
    ];
    const root = home;
    for (const platform of ["linux", "darwin"] as const) {
      for (const [i, [flag, switched, on]] of rows.entries()) {
        home = join(root, `${platform}-${i}`);
        if (flag && platform === "linux") unit(`"/opt/x" "${flag}"`);
        if (flag && platform === "darwin") plist("/opt/x", flag);
        if (switched) switches(switched);
        const runsOn = (where: NodeJS.Platform) =>
          (["runner", "cortex"] as const).filter((part) => serviceRuns(part, { env: {}, home, platform: where }));
        expect(runsOn(platform), `${platform} ${flag} ${switched}`).toEqual(on);
        // Each system has its own place for the file, and Windows none.
        expect([...runsOn(platform === "linux" ? "darwin" : "linux"), ...runsOn("win32")]).toEqual([]);
      }
    }
    home = root;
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
    expect(serviceRuns("runner", files())).toBe(false);
    expect(serviceHolds("runner", files())).toBe(true);
    // The file stays when the Cortex is switched off.
    switches('{ "runner": true, "cortex": false }');
    expect(serviceCortexUrl(files())).toBeNull();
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
});
