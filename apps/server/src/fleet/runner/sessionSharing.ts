import { join } from "node:path";
import { z } from "zod";
import { readPrivateJson, writePrivateJson } from "../../privateFile.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";

// The machine's own Share session history switch (docs/features/fleet.md#sessions-usage-and-transcripts). Its owner sets
// it on the machine with `<launcher> share-sessions on|off`, which writes this file in the runner's data dir; nothing the
// board or Cortex sends can, as no route writes it. One per machine, beside connection.json: not in a store, which is
// per board. Read at every transcript request, so a change applies without a restart.

export const SESSION_SHARING_FILE = "share-sessions.json";

const StoredSharing = z.object({
  share: z.boolean(),
  /** When its owner last set it, ISO. */
  at: z.string(),
});

export interface SessionSharingFile {
  /** Whether the machine's owner lets its sessions be read from elsewhere: on with no file, off when it can't be read. */
  read(): boolean;
  write(share: boolean): void;
}

export function createSessionSharingFile(runnerHomeDir: string, log: Logger = console): SessionSharingFile {
  const path = join(runnerHomeDir, SESSION_SHARING_FILE);
  /** The last reason it couldn't be read, so a file that stays broken is said once, not at every read. */
  let said: string | null = null;
  return {
    read() {
      try {
        const json = readPrivateJson(path);
        said = null;
        return json === null ? true : StoredSharing.parse(json).share;
      } catch (cause) {
        // Fail closed: a switch the owner may have set off is never read as on.
        const why = messageOf(cause);
        if (why !== said) log.warn(`[fleet] can't read ${path}, so session history isn't shared: ${why}`);
        said = why;
        return false;
      }
    },
    write: (share) => writePrivateJson(path, { share, at: new Date().toISOString() }),
  };
}
