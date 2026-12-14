import { localTimeZone } from "@repo/contracts";
import { afterEach, beforeEach } from "vitest";

/** Runs a file's tests on a host in `zone`, and puts the clock back for the other files of the worker. */
export function onHostIn(zone: string): void {
  // By name: on Windows, taking TZ away leaves the clock where it was.
  const own = localTimeZone();
  beforeEach(() => {
    process.env.TZ = zone;
  });
  afterEach(() => {
    process.env.TZ = own;
  });
}
