import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SERVICE_SWITCHES_FILE, ServiceSwitches } from "@repo/contracts";

// What the machine's background service runs, in a file of the runner's data dir: `service runner|server on|off` writes
// it and the running service follows it (supervisor.ts), so neither has to reach the other.

/** The defaults when there is no file. Throws when there is one that can't be read. */
export function readSwitches(homeDir: string): ServiceSwitches {
  let text: string;
  try {
    text = readFileSync(join(homeDir, SERVICE_SWITCHES_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ServiceSwitches.parse({});
    throw error;
  }
  return ServiceSwitches.parse(JSON.parse(text));
}

export function writeSwitches(homeDir: string, switches: ServiceSwitches): void {
  mkdirSync(homeDir, { recursive: true });
  const path = join(homeDir, SERVICE_SWITCHES_FILE);
  // Moved into place, so the service never reads half of it.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(switches, null, 2)}\n`);
  renameSync(tmp, path);
}
