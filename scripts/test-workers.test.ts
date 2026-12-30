import { afterEach, describe, expect, it, vi } from "vitest";
import { testWorkers } from "./test-workers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("testWorkers", () => {
  it("takes half the threads outside CI, on every system", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(testWorkers({ ci: false, platform, threads: 16 })).toEqual({ maxWorkers: 8 });
      expect(testWorkers({ ci: false, platform, threads: 7 })).toEqual({ maxWorkers: 3 });
    }
  });

  it("takes at least two outside CI", () => {
    for (const threads of [1, 2]) {
      expect(testWorkers({ ci: false, platform: "linux", threads })).toEqual({ maxWorkers: 2 });
    }
  });

  it("leaves Vitest's own count in CI on Linux", () => {
    expect(testWorkers({ ci: true, platform: "linux", threads: 4 })).toEqual({});
  });

  it("leaves one thread free in CI on Windows", () => {
    expect(testWorkers({ ci: true, platform: "win32", threads: 4 })).toEqual({ maxWorkers: 3 });
    for (const threads of [1, 2]) {
      expect(testWorkers({ ci: true, platform: "win32", threads })).toEqual({ maxWorkers: 1 });
    }
  });

  it("tells CI by the CI variable", () => {
    vi.stubEnv("CI", "true");
    expect(testWorkers({ platform: "linux", threads: 16 })).toEqual({});
    vi.stubEnv("CI", "");
    expect(testWorkers({ platform: "linux", threads: 16 })).toEqual({ maxWorkers: 8 });
  });
});
