import type { Device } from "@repo/contracts";

// In a file of its own, as the board's own code asks it too: devices.logic.ts is loaded with Settings.

/**
 * A new credential of an agent or a machine that nothing has used yet. It stops working when its time is up. A command
 * line's key also has a day it ends, which each use moves on.
 */
export const isWaiting = (device: Pick<Device, "kind" | "expiresAt">): boolean =>
  device.kind !== "browser" && device.kind !== "cli" && device.expiresAt !== null;
