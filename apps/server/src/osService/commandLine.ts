import { existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BRAND, CLI_INSTALL_DIR, CLI_LAUNCHER_NAME, SERVER_LAUNCHER_NAME } from "@repo/contracts";

/**
 * Points `~/.local/bin/<id>` at the command line in the release the service runs, as the install script does
 * (docs/features/cli.md#getting-it). The service does so at each start, as an update from a version before the command
 * line, or by the desktop app, runs no script. A program of the user's own by that name stays.
 */
export function linkCommandLine(root: string, home = homedir()): void {
  const target = join(root, "current", "bin", CLI_LAUNCHER_NAME);
  const command = join(home, ".local", "bin", CLI_LAUNCHER_NAME);
  try {
    if (!existsSync(target)) return;
    const there = lstatSync(command, { throwIfNoEntry: false });
    if (there) {
      const to = there.isSymbolicLink() ? readlinkSync(command) : null;
      if (to === target || !to?.split("/").some((part) => part === SERVER_LAUNCHER_NAME || part === CLI_INSTALL_DIR)) {
        return;
      }
    }
    mkdirSync(dirname(command), { recursive: true });
    const next = `${command}.${process.pid}`;
    symlinkSync(target, next);
    renameSync(next, command);
  } catch (error) {
    // The service runs as well without it.
    console.warn(`[${BRAND.id}] couldn't put the command line at ${command}:`, error);
  }
}
