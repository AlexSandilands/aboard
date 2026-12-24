import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { MachineKind } from "@repo/contracts";

// Whether this runner's machine is a laptop, a desktop or a server (docs/features/fleet.md#status-and-logins), for its
// icon and the filters on the Cortex page. It never changes while the runner runs, so it is found once.

/** SMBIOS chassis types (DSP0134, 7.4.1), which Linux and Windows both report. */
const LAPTOP_CHASSIS = new Set([8, 9, 10, 11, 14, 30, 31, 32]);
const DESKTOP_CHASSIS = new Set([3, 4, 5, 6, 7, 13, 15, 16, 24, 35, 36]);
const SERVER_CHASSIS = new Set([17, 23, 25, 28, 29]);

const ofChassis = (types: readonly number[]): MachineKind | null => {
  if (types.some((t) => LAPTOP_CHASSIS.has(t))) return "laptop";
  if (types.some((t) => SERVER_CHASSIS.has(t))) return "server";
  return types.some((t) => DESKTOP_CHASSIS.has(t)) ? "desktop" : null;
};

export interface KindProbes {
  platform: NodeJS.Platform;
  /** A file's text; null when it can't be read. */
  read: (path: string) => string | null;
  /** The names in a folder; none when it can't be read. */
  list: (path: string) => string[];
  /** What a command printed; rejects when it fails. */
  run: (command: string, args: readonly string[]) => Promise<string>;
}

export interface KindDetector {
  /** What was found so far: null while it is being found, or when it couldn't tell. Never waits. */
  current(): MachineKind | null;
}

const RUN_TIMEOUT_MS = 20_000;

const REAL: KindProbes = {
  platform: process.platform,
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  run: (command, args) =>
    new Promise((resolve, reject) => {
      execFile(command, args, { timeout: RUN_TIMEOUT_MS, windowsHide: true }, (error, stdout) =>
        error ? reject(error) : resolve(stdout),
      );
    }),
};

function onLinux({ read, list }: KindProbes): MachineKind | null {
  const chassis = ofChassis([Number(read("/sys/class/dmi/id/chassis_type")?.trim() || Number.NaN)]);
  // The computer's own battery, not a mouse's, which has another name.
  const battery = list("/sys/class/power_supply").some((name) => /^BAT/i.test(name));
  if (chassis === "laptop" || battery) return "laptop";
  // Windows' Linux is a virtual machine on somebody's own computer; any other is a server, whatever its chassis says.
  if (/microsoft/i.test(read("/proc/sys/kernel/osrelease") ?? "")) return "desktop";
  if (/^flags\s*:.*\bhypervisor\b/m.test(read("/proc/cpuinfo") ?? "")) return "server";
  return chassis;
}

/** `ProductType` is 1 for a workstation's Windows, and 2 or 3 for Windows Server. */
const WINDOWS_SCRIPT =
  "'product=' + (Get-CimInstance Win32_OperatingSystem).ProductType; " +
  "'chassis=' + ((Get-CimInstance Win32_SystemEnclosure).ChassisTypes -join ',')";

async function onWindows({ run }: KindProbes): Promise<MachineKind | null> {
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT]);
  const product = /^product=(\d+)/m.exec(out)?.[1];
  if (product === "2" || product === "3") return "server";
  return ofChassis((/^chassis=([\d,]+)/m.exec(out)?.[1] ?? "").split(",").filter(Boolean).map(Number));
}

const onMac = async ({ run }: KindProbes): Promise<MachineKind> =>
  (await run("/usr/bin/pmset", ["-g", "batt"])).includes("InternalBattery") ? "laptop" : "desktop";

export function createKindDetector(overrides: Partial<KindProbes> = {}): KindDetector {
  const probes = { ...REAL, ...overrides };
  let found: MachineKind | null = null;
  let asked = false;
  return {
    current() {
      if (asked) return found;
      asked = true;
      if (probes.platform === "linux") return (found = onLinux(probes));
      const finding =
        probes.platform === "win32" ? onWindows(probes) : probes.platform === "darwin" ? onMac(probes) : null;
      // One that couldn't tell shows as a server, as a runner from before this does.
      finding?.then((kind) => (found = kind)).catch(() => {});
      return found;
    },
  };
}
