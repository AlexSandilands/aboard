import { describe, expect, it } from "vitest";
import { ServiceSwitches } from "./machineService.ts";

describe("ServiceSwitches", () => {
  it("reads a file from before the board server was gone, dropping its part and switching nothing on for it", () => {
    expect(ServiceSwitches.parse({ runner: true, server: true, now: ["server", "runner"] })).toEqual({
      runner: true,
      cortex: false,
      now: ["runner"],
    });
  });
});
