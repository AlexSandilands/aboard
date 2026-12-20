import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PairedBoard } from "@repo/contracts";
import { z } from "zod";
import { readPrivateJson, writePrivateJson } from "../../privateFile.ts";

// Which board this machine connects to, and its credential (docs/features/fleet.md#a-machine-that-connects-by-itself).
// A file of its own in the runner's data dir, as the board's tokens have: not in the database, its settings or the API.
// `<id>-server connect` writes it and the running runner notices (outward.ts), so neither has to reach the other.

const StoredConnection = z.object({
  /** The board's address, as its user gave it. */
  url: z.string().min(1),
  token: z.string().min(1),
  /** Who answered there last, for the one-board rule and for saying it while the board is away. */
  board: PairedBoard,
  /**
   * The server there is a Cortex, as its last welcome said (ADR 0042): this machine keeps no copies of its tasks, so its
   * agents' calls are refused while it can't be reached, rather than answered from copies. Missing until it says so.
   */
  cortex: z.boolean().optional(),
});
export type StoredConnection = z.infer<typeof StoredConnection>;

export interface ConnectionFile {
  /** Null when this machine connects to no board. Throws when the file is there and can't be read. */
  read(): StoredConnection | null;
  write(connection: StoredConnection): void;
  remove(): void;
}

/** The file in a runner's data dir with the board it connects to. */
export const CONNECTION_FILE = "connection.json";

export function createConnectionFile(homeDir: string): ConnectionFile {
  const path = join(homeDir, CONNECTION_FILE);
  return {
    read() {
      const json = readPrivateJson(path);
      return json === null ? null : StoredConnection.parse(json);
    },
    write: (connection) => writePrivateJson(path, connection),
    remove: () => rmSync(path, { force: true }),
  };
}

/** The public half of a credential: the id the board knows it by. Safe to show. */
export const credentialId = (token: string): string => token.split(".", 1)[0] ?? "";

/**
 * The id of the credential the runner in `homeDir` connects with, read again only when the file changes: Cortex asks it
 * on every call its own runner passes on (services/machines/machineTrust.ts). Null without a file, or one that can't be read.
 */
export function connectionCredentialId(homeDir: string): () => string | null {
  const file = createConnectionFile(homeDir);
  const path = join(homeDir, "connection.json");
  let seen: { stamp: string; id: string | null } | null = null;
  return () => {
    let stamp: string;
    try {
      const stat = statSync(path);
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      seen = null;
      return null;
    }
    if (seen?.stamp !== stamp) {
      let id: string | null;
      try {
        const token = file.read()?.token;
        id = token ? credentialId(token) : null;
      } catch {
        id = null;
      }
      seen = { stamp, id };
    }
    return seen.id;
  };
}
