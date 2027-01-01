import { describe, expect, it } from "vitest";
import { everyInterval } from "./gitHosts.ts";

describe("everyInterval", () => {
  it("says an interval as it follows every", () => {
    expect(everyInterval(2 * 60_000)).toBe("2 minutes");
    expect(everyInterval(60_000)).toBe("minute");
    expect(everyInterval(90_000)).toBe("90 seconds");
  });
});
