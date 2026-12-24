import type { MachineKind } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import { createKindDetector } from "./machineKind.ts";

const linux = (files: Record<string, string>, power: string[] = []): MachineKind | null =>
  createKindDetector({
    platform: "linux",
    read: (path) => files[path] ?? null,
    list: () => power,
    run: () => Promise.reject(new Error("Nothing runs on Linux")),
  }).current();

const CHASSIS = "/sys/class/dmi/id/chassis_type";
const VIRTUAL = { "/proc/cpuinfo": "flags\t\t: fpu vme hypervisor lahf_lm\n" };

describe("what kind of computer a machine is", () => {
  it("goes by the chassis on Linux", () => {
    expect(linux({ [CHASSIS]: "10\n" })).toBe("laptop");
    expect(linux({ [CHASSIS]: "3\n" })).toBe("desktop");
    expect(linux({ [CHASSIS]: "23\n" })).toBe("server");
  });

  it("knows a laptop by its battery, and not a desktop by its mouse's", () => {
    expect(linux({}, ["AC", "BAT0"])).toBe("laptop");
    expect(linux({ [CHASSIS]: "3" }, ["hidpp_battery_0"])).toBe("desktop");
  });

  it("calls a virtual machine a server, except Windows' own Linux", () => {
    expect(linux({ [CHASSIS]: "3", ...VIRTUAL })).toBe("server");
    expect(linux({ ...VIRTUAL, "/proc/sys/kernel/osrelease": "6.6.87-microsoft-standard-WSL2" })).toBe("desktop");
  });

  it("says nothing when it can't tell", () => {
    expect(linux({})).toBeNull();
    expect(linux({ [CHASSIS]: "1" })).toBeNull();
  });

  it("asks Windows and macOS once, in the background", async () => {
    const kindOf = async (platform: NodeJS.Platform, out: string) => {
      const run = vi.fn<() => Promise<string>>(() => Promise.resolve(out));
      const detector = createKindDetector({ platform, run });
      expect(detector.current()).toBeNull();
      await new Promise((resolve) => setImmediate(resolve));
      const kind = detector.current();
      expect(run).toHaveBeenCalledTimes(1);
      return kind;
    };
    expect(await kindOf("win32", "product=1\r\nchassis=10\r\n")).toBe("laptop");
    expect(await kindOf("win32", "product=1\r\nchassis=3,3\r\n")).toBe("desktop");
    expect(await kindOf("win32", "product=3\r\nchassis=3\r\n")).toBe("server");
    expect(await kindOf("darwin", "-InternalBattery-0 (id=1)\t87%; discharging")).toBe("laptop");
    expect(await kindOf("darwin", "Now drawing from 'AC Power'")).toBe("desktop");
  });

  it("stays unknown when the check fails", async () => {
    const detector = createKindDetector({ platform: "win32", run: () => Promise.reject(new Error("no PowerShell")) });
    detector.current();
    await new Promise((resolve) => setImmediate(resolve));
    expect(detector.current()).toBeNull();
  });
});
