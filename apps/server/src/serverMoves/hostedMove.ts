import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import { readPrivateJson, writePrivateJson } from "../privateFile.ts";
import { switchAsked } from "./staged.ts";
import type { StoredSignIn } from "./signInFile.ts";

// What a joined machine's runner keeps of the server move it hosts (hosting.ts), from before it changes anything until
// the move ends or switches. The Cortex it starts for the move ends with the runner, so without this a move that is
// cancelled while the machine is off would leave its images and its sign-in behind for good.

export interface HostedMove {
  moveId: string;
  /** The Cortex data dir it goes to. */
  homeDir: string;
  /** The sign-in the data there had before the move, put back if it ends before the switch. */
  before: StoredSignIn | null;
}

// Private: the sign-in in it has the cookie secret and any provider's secret.
const pathIn = (runnerHome: string): string => join(runnerHome, "hosted-server-move.json");

export const readHostedMove = (runnerHome: string): HostedMove | null =>
  readPrivateJson(pathIn(runnerHome)) as HostedMove | null;

export const keepHostedMove = (runnerHome: string, move: HostedMove): void =>
  writePrivateJson(pathIn(runnerHome), move);

export const forgetHostedMove = (runnerHome: string): void => rmSync(pathIn(runnerHome), { force: true });

/**
 * How the move stands in that data, as the Cortex that isn't running left it: `ended` once it was cancelled or its time
 * ran out, which is when that Cortex would cancel it; `switched` from the commit on, when what is there is the server's.
 */
export function standOf({ homeDir, moveId }: HostedMove, now: Date): "copying" | "ended" | "switched" {
  if (switchAsked(homeDir)) return "switched";
  const path = join(homeDir, SERVER_DB_FILE);
  // Stopped before the new Cortex had the move: the old one doesn't count on anything here yet.
  if (!existsSync(path)) return "ended";
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT state, data_json FROM server_moves WHERE id = ? AND side = 'to'").get(moveId) as
      | { state: string; data_json: string }
      | undefined;
    if (!row || row.state === "cancelled") return "ended";
    if (row.state !== "allowed" && row.state !== "built") return "switched";
    const { copyUntil } = JSON.parse(row.data_json) as { copyUntil: string };
    return Date.parse(copyUntil) <= now.getTime() ? "ended" : "copying";
  } finally {
    db.close();
  }
}
