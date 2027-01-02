import type { BoardRef, CreateBoardInput, DeviceMachine, ListedBoard, UpdateBoardInput } from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { Commands } from "../commands/index.ts";
import type { CortexBackup } from "../cortexBackup/index.ts";
import type { SharedGitLogins } from "../integrations/index.ts";
import type { UpdateCheck } from "../integrations/updateCheck.ts";
import type { PriceListState } from "../integrations/usage/modelPrices.ts";
import type { BoardBringing } from "../oldBoards/service.ts";
import type { ProjectMoves } from "../projectMoves/index.ts";
import type { ServerMoves } from "../serverMoves/index.ts";
import type { ServerData } from "../services/core.ts";
import type { SharedChange } from "../services/sharedRepos.ts";
import type { Services } from "../services/types.ts";
import type { CliSignIns } from "../services/access/cliSignIn.ts";
import type { AppSignInCodes } from "../services/access/appSignIn.ts";
import type { FailureLimit } from "../services/access/failureLimit.ts";
import type { SharedMachines } from "./boardMachines.ts";
import type { OthersOnMachine } from "../sail/limits.ts";
import type { CortexUpdater } from "../updates/updater.ts";

// What a board knows of the server it is on (ADR 0033). A board needs none of it to do its own work; what has to look
// across boards goes through `AppContext.server`, which a runner and a test of one board have none of.

/** A board that can be read: it runs, or it is archived. */
export interface ReadableBoard {
  id: string;
  name: string;
  archived: boolean;
  ctx: AppContext;
  /** Its whole app, behind its own guard. A request's path is a board's with or without the board in front. */
  fetch(request: Request, env?: unknown): Promise<Response>;
}

/** A board as a tool names it: cheap to read, whatever state it is in. */
export interface BoardSummary extends Pick<ListedBoard, "id" | "name" | "state" | "error" | "moved"> {}

/** The server's boards, for the routes and tools that act on more than their own. */
export interface Boards {
  /** Every board as the Boards page lists it. */
  list(): ListedBoard[];
  /** `BoardList.serverMovedTo`. */
  serverMovedTo(): string | null;
  /** Every board, without what has to be read from its database. Oldest first. */
  all(): BoardSummary[];
  /** The boards that can be read now, the default one first and the archived ones last. */
  readable(): ReadableBoard[];
  /**
   * The board an address without a board opens: one that runs, else one that opens read-only. Only when none opens is
   * it one that failed to, and then it isn't in `readable`.
   */
  defaultId(): string;
  /** The id of the board that the address of a page names, by its id or its name there; null for none. */
  atAddress(named: string): string | null;
  /** The board whose name and settings are the server's own; null while there is none. */
  firstId(): string | null;
  /** Whether the server has more boards that run than one, so that a board has to be named. */
  several(): boolean;
  create(input: CreateBoardInput): Promise<ListedBoard>;
  update(id: string, input: UpdateBoardInput): ListedBoard;
  /** Makes it read-only and stops what it runs. CONFLICT for the last one, and while agents are at work for it. */
  archive(id: string): Promise<ListedBoard>;
  /** An archived board runs again; one that couldn't be opened is tried again. */
  restore(id: string): Promise<ListedBoard>;
  /** For good. `typed` has to be its name, and it has to be archived, or not to open at all. */
  delete(id: string, typed: string): Promise<void>;
  /** The machine each `runner` credential belongs to, online as its one connection is. */
  machines: () => Map<string, DeviceMachine & { board: string }>;
  /**
   * A credential was revoked: whatever is connected with it is cut off, and the approvals a machine's trust gave are
   * cancelled, on every board.
   */
  credentialRevoked: (deviceId: string) => void;
  /**
   * A machine's trust changed: on every board, each on its own, the approvals a trust gave beyond what its credential has
   * now are cancelled (approvals.recheckTrust). An archived board is swept when it is restored. Throws the first board's
   * failure once every other board has been swept, so the owner can try again.
   */
  trustLowered: () => void;
}

/** One board's own view of its server. */
export interface BoardScope extends ServerData {
  boardId: string;
  /** Where everything the board serves is, under the server's address: `/b/<id>`. */
  basePath: string;
  /** Where a link to its pages leads for good, by its id: nothing for the first board while it runs, so its links stay as they were. */
  pagePath: () => string;
  /** What is in front of its pages in the address bar: `pagePath` with its name, which a rename changes (`boardAddressNames`). */
  pageAddress: () => string;
  name(): string;
  /** How a prompt names it, for an agent that reaches every board; null while there is no other. */
  ref: () => BoardRef | null;
  boards: Boards;
  /** The machine name it goes by until it is given one: the first board's with its own name. Null for the first. */
  defaultMachineName: () => string | null;
  readOnly: () => string | null;
  /** Why the latest changes to the list of boards aren't in a cloud server's bucket. */
  listCopyProblem: () => string | null;
  zoneSet: (zone: string, moved: boolean) => void;
  /** The other boards that run. */
  others: () => Array<{ name: string; services: Services }>;
  /** Whether the server has no other board, an archived one included. */
  onlyBoard: () => boolean;
  /** This board changed something every board shares (ADR 0050): the others follow. */
  sharedChanged: (change: SharedChange) => void;
  agentsElsewhere: () => number;
  /** What the other boards here have taken of a machine they share. */
  otherBoardsOn: (machineId: string, at: Date) => OthersOnMachine;
  wrongCodes: FailureLimit;
  failedSignIns: FailureLimit;
  appSignIns: AppSignInCodes;
  cliSignIns: CliSignIns;
  priceList: PriceListState;
  /** One for every board, so a change of account that one of them sees changes the login of all. */
  gitLogins: SharedGitLogins;
  /** The server's machines, which work for every board here (ADR 0038). */
  machines: SharedMachines;
  /** Moves of a project from one board here to another (ADR 0040). */
  projectMoves: () => ProjectMoves;
  /** A Cortex's moves of the whole server to or from another host (ADR 0043); null on any other server. */
  serverMoves: () => ServerMoves | null;
  /** A Cortex's: the old board server's folder and board files. */
  bringing: () => BoardBringing | null;
  /** A Cortex's: the backup of every board to one GitHub repository. */
  backup: () => CortexBackup | null;
  /** A Cortex's: whether a newer version of it is out, asked at least once a day for the whole server. */
  updates: () => UpdateCheck | null;
  /** A Cortex's: its update of itself, where it can (ADR 0057). */
  updater: () => CortexUpdater | null;
  /** Runs commands, and keeps those that wait for the owner's yes (ADR 0061). */
  commands: () => Commands;
  /** Something was done on it: kept to the minute, for the Boards page. */
  used(): void;
  /** A Cortex's: the instance id of this computer's runner inside it (ADR 0041), when it has one. */
  ownRunner: () => string | null;
  /** A Cortex's: the id of the credential this computer's runner connects with, when it has one. */
  ownRunnerDevice: () => string | null;
}
