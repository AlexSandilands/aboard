import type { RunGit } from "../../integrations/backup/backup.ts";
import type { CortexLink } from "./cortexLink.ts";
import type { FolderGate } from "./folderReads.ts";
import type { SharedGitLogins } from "../../integrations/index.ts";
import type { MachineReads } from "../../integrations/machineReads.ts";
import type { LoginDetector } from "./logins.ts";
import type { SelfUpdater } from "./selfUpdate.ts";
import type { SessionSharingFile } from "./sessionSharing.ts";
import type { StoreAtWork } from "./share.ts";

// What a store on a runner knows of the others (ADR 0038): the runner works for every board of one server, with a store
// for each. A store needs none of it to do its board's work; what is the machine's, or counted across the boards, goes
// through `RunnerScope`, which a board and a test of one store have none of.

/** What is going on: all the work an update waits for, and the agents among it (its runs, and operations that run one). */
export interface InFlight {
  work: number;
  agents: number;
}

/** One store's view of the runner it is in. */
export interface RunnerScope {
  /** The server's id for the board this store is for; null for the first store, the board the runner knows the server by. */
  boardId: string | null;
  /** Work going on in every store: an update or a restart of the runner waits for all of it. */
  workInFlight(): number;
  /** The same, with how many of it are an agent. */
  inFlight(): InFlight;
  /** What the first store does for the whole machine; null in the first store itself. */
  machine: { updater: SelfUpdater; logins: LoginDetector } | null;
  /** What the stores read of their one computer, read once for all of them; a store alone (a test's) has its own. */
  reads?: MachineReads;
  /** Who the machine's `gh` is signed in as, checked once for all of them too. */
  gitLogins?: SharedGitLogins;
  /** Every store that is open, this one too, for what is counted across them. */
  stores(): StoreAtWork[];
  /**
   * Removes the store of a board the server deleted, with its folder; nothing for one there is none of, or the first.
   * The reason it can't while it still works for that board, or a worktree of the board's has changes that aren't
   * committed.
   */
  dropStore(boardId: string): Promise<string | null>;
  /**
   * How this store asks the Cortex it works for, whose tasks it keeps no copies of (ADR 0042); null while the runner
   * isn't connected to one.
   */
  cortex(): CortexLink | null;
  /**
   * The machine's own Share session history switch, which only its owner sets, on the machine: one file in the runner's
   * data dir for every store, as it is the machine's choice and not a board's. Read only: `share-sessions` writes it.
   */
  sessionSharing: Pick<SessionSharingFile, "read">;
  /** Runs git for what an agent's call names here, instead of the usual way (a test's). */
  runGit?: RunGit | undefined;
  /** Opens a folder an agent's call names here, instead of the usual way (a test's). */
  folderGate?: FolderGate | undefined;
}
