import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  CortexMoveStatus,
  isMoveOver,
  MOVE_ALLOW_PATH,
  MOVE_HELLO_PATH,
  MOVE_KEY_PATH,
  MOVE_PROTOCOL,
  MOVES_PATH,
  MoveExport,
  MoveHello,
  MoveKey,
  parseCortexAddress,
  repositoryAddressOf,
  type BoardDump,
  type BoardMoveRefusal,
  type MoveDirection,
  type MoveKind,
  type MoveManifest,
  type MovePreview,
  type MoveStage,
  type MoveView,
  type StartedMove,
  type StartMoveInput,
} from "@repo/contracts";
import { THIS_COMPUTERS } from "../boards/copySettings.ts";
import type { BoardHost } from "../boards/host.ts";
import { migrationNames } from "../db/database.ts";
import type { MoveRecord } from "../db/repos/moves.ts";
import { AppError } from "../errors.ts";
import { isOwnComputer } from "../http/addresses.ts";
import type { RunGit } from "../integrations/backup.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { dumpMigrationExtras } from "../services/backup/dump.ts";
import { upgradeDump } from "../services/backup/restore.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { held, moveRefusals, refusalText, type MovingBoard } from "./checks.ts";
import { refusalsIn } from "./cortexSide.ts";
import { fitForComputer } from "./fit.ts";
import {
  assembledDump,
  boardImages,
  buildBoard,
  dumpParts,
  partsDir,
  removeParts,
  writeDumpPart,
  writeImage,
} from "./parts.ts";

// A computer's side of a move (ADR 0037, docs/features/board-moves.md). It makes every call: Cortex can't reach a
// computer at home. Each step is kept in `server.sqlite` before it is taken, and a move that is driven again (after a
// lost answer, or a restart) first asks Cortex where it stands, so the two sides never both have the board in charge.

/** What the computer keeps of a move beside the columns. */
interface ComputerData {
  cortexUrl: string;
  boardName: string | null;
  deleteOld: boolean;
  /** While waiting for the owner's yes. */
  secret?: string;
  state?: string;
  cortexMoveId?: string;
  key?: string;
  progress: { done: number; total: number } | null;
  error: string | null;
  refusals: BoardMoveRefusal[];
  /** Moving to Cortex: this board is archived for the move. */
  archived?: boolean;
  /** Moving from Cortex: what to fetch, once Cortex archived its board. */
  manifest?: MoveManifest;
  /** Moving from Cortex: the board here is built, not listed. */
  built?: boolean;
  /** Why the move is to be cancelled, once Cortex can be told. */
  aborting?: string;
  /** The commit was asked for: Cortex may have the board from then on, whatever the answer. */
  commitSent?: boolean;
  newBoard?: { name: string; url: string } | null;
  old?: "archived" | "deleted" | null;
  oldNote?: string | null;
  madeBoard?: { name: string; path: string } | null;
  /** A migration's checkouts Cortex couldn't set, as it said. */
  checkouts?: string[];
  /** A migration's: where other machines reach Cortex, as it said at the commit. */
  machineUrl?: string | null;
  machineListens?: boolean;
  dismissed?: boolean;
  /** Absent before migrations: a `move`. */
  kind?: MoveKind;
  /** A migration's move: the migration it is one board of (migration.ts). */
  migration?: string;
}

/** Cortex couldn't be reached, or failed for a while: the step is tried again later. */
class Unreachable extends Error {}

/** The owner cancelled the move, or turned the leaving board back on, while a step was under way. */
class Aborted extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** How long the owner has to answer in the browser. */
const ALLOW_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 60_000;
/** Each part and image is sent this often before Cortex counts as unreachable for now. */
const TRIES = 3;
const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newMoveId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
const challengeOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

/** The index of a migration name, as a number to compare two servers' schemas by. */
const schemaIndex = (name: string): number => Number.parseInt(name, 10);

function generalOf(dump: BoardDump): unknown {
  const row = dump.settings.find(({ key }) => key === GENERAL_PROJECT_KEY);
  return typeof row?.value_json === "string" ? (JSON.parse(row.value_json) as unknown) : null;
}

export interface ComputerMoves {
  preview(boardId: string, direction: StartMoveInput["direction"]): Promise<MovePreview>;
  /** Asks Cortex whether it can take part, and makes the address the owner opens to allow the move. */
  start(boardId: string, input: StartMoveInput): Promise<StartedMove>;
  /** Cortex's answer, as the owner's browser brings it back. Starts the move on a yes. */
  allowed(answer: { state?: string; code?: string; error?: string }): Promise<MoveView | null>;
  current(): MoveView | null;
  get(id: string): MoveView;
  /** Tries a move that is waiting for Cortex again now. */
  retry(id: string): MoveView;
  /** Cancels a move that isn't committed yet. */
  cancel(id: string): Promise<MoveView>;
  /** Hides a move that is over from the move screen. */
  dismiss(id: string): void;
  /** The owner turned this board back on while it was leaving. */
  restoredWhileMoving(boardId: string): void;
  /** Drives the moves a stop or restart left unfinished. */
  resume(): void;
  /** Settles once no move is being driven; for tests. */
  idle(): Promise<void>;
  close(): void;
  /** A migration's move it made (migration.ts): drives it as any other. */
  driveMove(id: string): void;
  /** Told when a move ends: done, failed or cancelled. */
  onOver: ((move: MoveRecord) => void) | null;
  /** The repository each project's folder's `origin` names, for those with none stored. */
  originsOf(
    projects: ReadonlyArray<{ id: string; repository: string | null; folder: string | null }>,
  ): Promise<Map<string, string>>;
  /** Refuses a Cortex that can't take part: unreachable, not a Cortex, or too old or too new for this board. */
  checkCortex(url: string, direction: MoveDirection): Promise<void>;
}

export function createComputerMoves(
  host: BoardHost,
  deps: {
    fetch: typeof fetch;
    runGit: RunGit;
    log: Logger;
    now: () => Date;
    port: () => number;
    /** The installs of this computer's runners, whose folders its projects are. */
    runners: () => string[];
  },
): ComputerMoves {
  const { store } = host;
  const { log, now } = deps;
  const driving = new Map<string, Promise<void>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const attempts = new Map<string, number>();
  let closed = false;

  const dataOf = (move: MoveRecord) => move.data as unknown as ComputerData;
  const recordOf = (id: string): MoveRecord => {
    const move = store.moves.get(id);
    if (!move || move.side !== "computer") throw new AppError("NOT_FOUND", `No move ${id}`);
    return move;
  };
  const save = (
    id: string,
    change: { stage?: MoveStage; data?: Partial<ComputerData>; boardId?: string | null; newBoardId?: string | null },
  ): MoveRecord => {
    const move = recordOf(id);
    const next: MoveRecord = {
      ...move,
      ...(change.boardId !== undefined ? { boardId: change.boardId } : {}),
      ...(change.newBoardId !== undefined ? { newBoardId: change.newBoardId } : {}),
      state: change.stage ?? move.state,
      data: { ...move.data, ...change.data },
      updatedAt: now().toISOString(),
    };
    store.write(() => store.moves.put(next));
    if (change.stage && isMoveOver(change.stage) && !isMoveOver(move.state as MoveStage)) {
      // After this save's caller has carried on: a migration's next board starts from a clean stack.
      queueMicrotask(() => service.onOver?.(recordOf(id)));
    }
    return next;
  };

  const viewOf = (move: MoveRecord): MoveView => {
    const data = dataOf(move);
    return {
      id: move.id,
      direction: move.direction,
      kind: data.kind ?? "move",
      cortexUrl: data.cortexUrl,
      boardName: data.boardName,
      deleteOld: data.deleteOld,
      stage: move.state as MoveStage,
      archivedHere:
        move.state === "failed" &&
        move.direction === "to-cortex" &&
        store.boards.get(move.boardId ?? "")?.moved?.state === "moving",
      progress: data.progress,
      error: data.error,
      refusals: data.refusals,
      newBoard: data.newBoard ?? null,
      old: data.old ?? null,
      oldNote: data.oldNote ?? null,
      madeBoard: data.madeBoard ?? null,
      checkouts: data.checkouts ?? [],
      startedAt: move.createdAt,
      updatedAt: move.updatedAt,
    };
  };

  // Calls to Cortex.

  async function call(move: MoveRecord, path: string, init: RequestInit = {}): Promise<Response> {
    const data = dataOf(move);
    let res: Response;
    try {
      res = await deps.fetch(`${data.cortexUrl}${path}`, {
        ...init,
        headers: {
          ...(data.key ? { authorization: `Bearer ${data.key}` } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        redirect: "manual",
      });
    } catch (error) {
      throw new Unreachable(`Couldn't reach ${data.cortexUrl}: ${messageOf(error)}`);
    }
    if (res.status >= 500 || res.status === 429) {
      throw new Unreachable(`${data.cortexUrl} answered ${res.status}`);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
      const message = typeof body?.error === "string" ? body.error : body?.error?.message;
      throw new AppError(res.status === 409 ? "CONFLICT" : "VALIDATION", message ?? `Cortex answered ${res.status}`);
    }
    return res;
  }
  const json = async (move: MoveRecord, path: string, init?: RequestInit & { json?: unknown }) => {
    const { json: body, ...rest } = init ?? {};
    const res = await call(move, path, {
      ...rest,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
            method: rest.method ?? "POST",
          }),
    });
    return await res.json();
  };
  const movePath = (move: MoveRecord, rest = "") => `${MOVES_PATH}/${dataOf(move).cortexMoveId}${rest}`;
  /** A call that is sent again a few times before Cortex counts as unreachable. */
  async function tried<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Unreachable) || attempt >= TRIES) throw error;
      }
    }
  }
  const cortexStatus = async (move: MoveRecord) => CortexMoveStatus.parse(await json(move, movePath(move)));

  // Steps.

  const abortingOf = (id: string): string | undefined => dataOf(recordOf(id)).aborting;
  /** Checked between parts and before each call that changes something, so a cancel stops the move where it is. */
  const stopIfAborting = (id: string): void => {
    const why = abortingOf(id);
    if (why) throw new Aborted(why);
  };

  const fail = (id: string, error: string, refusals: BoardMoveRefusal[] = []): void => {
    save(id, { stage: "failed", data: { error, refusals, progress: null, key: undefined } });
    logInfo(log, "moves", `a move failed: ${error}`);
  };

  /** The board's repository for each project whose folder names one and whose address was never filled in. */
  async function origins(
    projects: ReadonlyArray<{ id: string; repository: string | null; folder: string | null }>,
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const project of projects) {
      if (project.repository || !project.folder) continue;
      const answer = await deps.runGit(["remote", "get-url", "origin"], project.folder).catch(() => null);
      const address = answer?.code === 0 ? repositoryAddressOf(answer.stdout) : null;
      if (address) found.set(project.id, address);
    }
    return found;
  }

  /** What stands in the way of the board leaving, with each folder's origin filled in as the move would. */
  async function refusalsOf(
    ctx: MovingBoard,
    direction: MoveDirection,
    kind: MoveKind = "move",
  ): Promise<BoardMoveRefusal[]> {
    if (direction !== "to-cortex" || kind === "migration") return moveRefusals(ctx, direction, { kind });
    const projects = ctx.services.projects.list({ includeArchived: true });
    const found = await origins(
      projects.map((p) => ({ id: p.id, repository: p.repository ?? null, folder: p.workspaceRoot ?? null })),
    );
    return moveRefusals(ctx, direction, { origins: found });
  }

  /**
   * A migration takes the tasks machines hold back before it checks the board (#399): each is asked for, in turn, and
   * one a run still works on stays held, which the check then names.
   */
  async function takeBackHeld(ctx: NonNullable<ReturnType<BoardHost["moving"]["contextOf"]>>): Promise<void> {
    if (held(ctx).length === 0) return;
    const rows = ctx.db.prepare("SELECT task_id FROM task_holds ORDER BY held_at").all() as Array<{ task_id: string }>;
    for (const { task_id: taskId } of rows) {
      await ctx.integrations.fleetSync.pullBack(taskId, {}, "migration").catch((error: unknown) => {
        logInfo(log, "moves", `a held task wasn't given back for the migration: ${messageOf(error)}`);
      });
    }
  }

  async function sendBoard(move: MoveRecord): Promise<void> {
    const boardId = move.boardId!;
    const ctx = host.moving.contextOf(boardId);
    if (!ctx) throw new AppError("CONFLICT", "The board to move can't be read");
    save(move.id, { stage: "copying" });
    const dump = ctx.services.backup.dump();
    const found = await origins(
      dump.projects.map((p) => ({
        id: String(p.id),
        repository: p.repository ? String(p.repository) : null,
        folder: p.workspace_root ? String(p.workspace_root) : null,
      })),
    );
    stopIfAborting(move.id);
    const filled: BoardDump = {
      ...dump,
      projects: dump.projects.map((p) => ({ ...p, repository: p.repository ?? found.get(String(p.id)) ?? null })),
    };
    const record = store.boards.get(boardId)!;
    // A migration carries the board's history a move leaves here, and each repository's folder as its checkout.
    const migration = dataOf(move).kind === "migration";
    const { parts, bytes, sha256 } = dumpParts(
      migration ? { ...filled, migration: dumpMigrationExtras(ctx.db, THIS_COMPUTERS) } : filled,
    );
    const attachmentsDir = host.moving.attachmentsDirOf(boardId);
    const manifest: MoveManifest = {
      board: { name: record.name, color: record.color },
      dumpBytes: bytes,
      dumpSha256: sha256,
      parts: parts.length,
      images: boardImages(filled, attachmentsDir).images,
      runners: deps.runners(),
      ...(migration
        ? {
            migration: {
              // Every folder but the General project's, which has none of its own on Cortex.
              checkouts: filled.projects.flatMap((p) =>
                p.workspace_root && p.id !== generalOf(filled)
                  ? [{ projectId: String(p.id), folder: String(p.workspace_root) }]
                  : [],
              ),
            },
            sameComputer: isOwnComputer(dataOf(move).cortexUrl),
          }
        : {}),
    };
    const missing = (await tried(() => json(move, movePath(move, "/manifest"), { json: manifest }))) as {
      parts: number[];
      images: string[];
    };
    const total = missing.parts.length + missing.images.length;
    let done = 0;
    save(move.id, { data: { progress: { done, total } } });
    const put = async (path: string, body: Uint8Array) => {
      stopIfAborting(move.id);
      await tried(() =>
        call(move, path, {
          method: "PUT",
          body: Buffer.from(body),
          headers: { "content-type": "application/octet-stream" },
        }),
      );
      done += 1;
      save(move.id, { data: { progress: { done, total } } });
    };
    for (const index of missing.parts) await put(movePath(move, `/parts/${index}`), parts[index]!);
    for (const path of missing.images)
      await put(movePath(move, `/images/${path}`), readFileSync(join(attachmentsDir, path)));
  }

  async function fetchBoard(move: MoveRecord): Promise<void> {
    const manifest = dataOf(move).manifest!;
    const dir = partsDir(host.config.homeDir, move.id);
    const total = manifest.parts + manifest.images.length;
    let done = 0;
    save(move.id, { stage: "copying", data: { progress: { done, total } } });
    const got = async (path: string): Promise<Uint8Array> => {
      stopIfAborting(move.id);
      const res = await tried(() => call(move, path));
      const bytes = new Uint8Array(await res.arrayBuffer());
      done += 1;
      save(move.id, { data: { progress: { done, total } } });
      return bytes;
    };
    for (let index = 0; index < manifest.parts; index += 1) {
      writeDumpPart(dir, index, manifest, await got(movePath(move, `/parts/${index}`)));
    }
    for (const image of manifest.images) {
      writeImage(dir, image.path, manifest, await got(movePath(move, `/images/${image.path}`)));
    }
    stopIfAborting(move.id);
    save(move.id, { stage: "building" });
    const dump = upgradeDump(assembledDump(dir, manifest));
    // A project gets the folder another board here has for its repository.
    const folders = new Map<string, string>();
    for (const board of host.readable()) {
      for (const project of board.ctx.services.projects.list({ includeArchived: true })) {
        if (project.repository && project.workspaceRoot && !folders.has(project.repository)) {
          folders.set(project.repository, project.workspaceRoot);
        }
      }
    }
    // A build the server stopped in the middle of left its board behind; it is never listed, so it goes.
    if (recordOf(move.id).newBoardId) host.moving.dropStaged(recordOf(move.id).newBoardId!);
    const staged = host.moving.stage();
    save(move.id, { newBoardId: staged.id });
    try {
      // A project's folder on Cortex is one here when its machine is one of this computer's runners.
      const runners = new Set(deps.runners());
      const own = new Set((manifest.folderMachines ?? []).filter((m) => runners.has(m.instanceId)).map((m) => m.id));
      buildBoard(fitForComputer(dump, folders, own), staged, {
        imagesFrom: join(dir, "images"),
        images: manifest.images,
      });
    } catch (error) {
      host.moving.dropStaged(staged.id);
      save(move.id, { newBoardId: null });
      throw error;
    }
    removeParts(dir);
    save(move.id, { data: { built: true } });
  }

  /** The new board is on: the old one stays off, or goes. */
  async function finish(id: string, status: CortexMoveStatus): Promise<void> {
    const move = save(id, { stage: "finishing" });
    const data = dataOf(move);
    if (move.direction === "to-cortex") {
      const url = status.board ? `${data.cortexUrl}${status.board.path}` : data.cortexUrl;
      const boardId = move.boardId!;
      const record = store.boards.get(boardId);
      let old: ComputerData["old"] = "archived";
      let oldNote: string | null = null;
      let madeBoard: ComputerData["madeBoard"] = null;
      if (record && record.archivedAt === null) {
        old = null;
        oldNote = "You turned this board back on during the move, so it runs beside the one on Cortex.";
      } else if (record) {
        host.moving.left(boardId, url);
        if (data.deleteOld) {
          try {
            const { made } = await host.moving.removeLeft(boardId);
            old = "deleted";
            if (made) madeBoard = { name: made.name, path: made.path };
          } catch (error) {
            oldNote = `It wasn't deleted, and stays archived here: ${messageOf(error)}`;
          }
        }
      }
      save(id, {
        stage: "done",
        data: {
          newBoard: { name: status.board?.name ?? data.boardName ?? "", url },
          old,
          oldNote,
          madeBoard,
          checkouts: status.checkouts,
          machineUrl: status.machineUrl,
          machineListens: status.machineListens,
          progress: null,
          error: null,
          // A migration still asks Cortex for the machines' join codes with it; the migration clears it once they joined.
          key: data.kind === "migration" ? data.key : undefined,
        },
      });
    } else {
      const manifest = data.manifest!;
      let listed: Awaited<ReturnType<typeof host.moving.listStaged>>;
      try {
        listed = await host.moving.listStaged(move.newBoardId!, manifest.board);
      } catch (error) {
        // Cortex has let its board go, so the copy here is the one that counts: it is kept and tried again.
        throw new Unreachable(`The board came over, but couldn't be opened here: ${messageOf(error)}`);
      }
      const deleted = data.deleteOld && status.why === null;
      save(id, {
        stage: "done",
        data: {
          newBoard: { name: listed.name, url: listed.path },
          old: deleted ? "deleted" : "archived",
          oldNote: status.why,
          progress: null,
          error: null,
          key: undefined,
        },
      });
    }
    logInfo(log, "moves", `a board moved ${move.direction}`);
  }

  /** Ends a move that isn't committed, once Cortex has said so: the board here runs again, or the one built goes. */
  async function settleCancelled(id: string, why: string): Promise<void> {
    const move = recordOf(id);
    if (move.direction === "to-cortex" && move.boardId) await host.moving.stay(move.boardId);
    if (move.direction === "from-cortex" && move.newBoardId) host.moving.dropStaged(move.newBoardId);
    removeParts(partsDir(host.config.homeDir, id));
    const cancelled = why === "cancelled";
    save(id, {
      stage: cancelled ? "cancelled" : "failed",
      data: { error: cancelled ? null : why, progress: null, key: undefined, aborting: undefined },
    });
  }

  async function abort(id: string, why: string): Promise<void> {
    const move = save(id, { data: { aborting: why } });
    let status: CortexMoveStatus;
    try {
      status = CortexMoveStatus.parse(await json(move, movePath(move, "/cancel"), { json: { why } }));
    } catch (error) {
      // Refused: it is done, or cancelled already. Where it stands decides.
      if (!(error instanceof AppError)) throw error;
      status = await cortexStatus(move);
    }
    if (status.state === "committed") return finish(id, status);
    if (status.state !== "cancelled")
      throw new AppError("CONFLICT", `Cortex didn't cancel the move: it is ${status.state}`);
    await settleCancelled(id, why);
  }

  /** Whether anything changed on either side yet, so that a failure has to be settled with Cortex. */
  const changedAnything = (move: MoveRecord): boolean => {
    const data = dataOf(move);
    return Boolean(data.archived || data.manifest);
  };

  async function step(id: string): Promise<void> {
    let move = recordOf(id);
    let data = dataOf(move);
    if (isMoveOver(move.state as MoveStage) || move.state === "allowing") return;
    if (data.aborting) return abort(id, data.aborting);

    if (move.direction === "to-cortex" && !data.archived) {
      const boardId = move.boardId!;
      const ctx = host.moving.contextOf(boardId);
      if (!ctx) return fail(id, "The board can't be read, so it can't be moved");
      const kind = data.kind ?? "move";
      if (kind === "migration") await takeBackHeld(ctx);
      const refusals = await refusalsOf(ctx, move.direction, kind);
      if (refusals.length > 0) {
        await json(move, movePath(move, "/cancel"), { json: { why: "refused" } }).catch(() => undefined);
        return fail(id, "The board can't move now. Nothing changed.", refusals);
      }
      if (ctx.services.settings.get().backupEnabled) {
        save(id, { stage: "backing-up" });
        const backup = await ctx.integrations.runBackup();
        if (backup.lastError) {
          await json(move, movePath(move, "/cancel"), { json: { why: "backup failed" } }).catch(() => undefined);
          return fail(
            id,
            `The last backup failed, so the move stopped and nothing changed: ${backup.lastError}. Fix the backup, or switch it off, then move the board again.`,
          );
        }
      }
      const why = abortingOf(id);
      if (why) return abort(id, why);
      save(id, { stage: "archiving" });
      try {
        await host.moving.leave(boardId, { to: data.cortexUrl, direction: move.direction, kind });
      } catch (error) {
        await json(move, movePath(move, "/cancel"), { json: { why: "refused" } }).catch(() => undefined);
        return fail(id, `The board can't move now: ${messageOf(error)}`, refusalsIn(error) ?? []);
      }
      move = save(id, { data: { archived: true } });
      data = dataOf(move);
    }

    if (move.direction === "from-cortex" && !data.manifest) {
      save(id, { stage: "archiving" });
      const exported = MoveExport.parse(await json(move, movePath(move, "/export"), { json: {} }));
      if (!exported.ok) {
        await json(move, movePath(move, "/cancel"), { json: { why: "refused" } }).catch(() => undefined);
        return fail(id, "The board on Cortex can't move now. Nothing changed.", exported.refusals);
      }
      move = save(id, { data: { manifest: exported.manifest, boardName: exported.manifest.board.name } });
      data = dataOf(move);
    }

    let status = await cortexStatus(move);
    if (status.state === "cancelled")
      return settleCancelled(id, `Cortex cancelled the move: ${status.why ?? "no reason given"}`);
    if (status.state === "committed") return finish(id, status);

    try {
      if (move.direction === "to-cortex" && status.state === "allowed") {
        await sendBoard(move);
        stopIfAborting(id);
        save(id, { stage: "building", data: { progress: null } });
        status = CortexMoveStatus.parse(await json(move, movePath(move, "/build"), { json: {} }));
      }
      if (move.direction === "from-cortex" && !data.built) await fetchBoard(move);
      // Opened once before Cortex lets its board go, so what fails here fails while the move can still be undone.
      if (move.direction === "from-cortex") host.moving.checkStaged(recordOf(id).newBoardId!);
      stopIfAborting(id);
    } catch (error) {
      if (error instanceof Unreachable) throw error;
      if (error instanceof Aborted) return abort(id, error.why);
      // Whatever went wrong will go wrong again: the move ends, and the board that left comes back on.
      return abort(id, messageOf(error));
    }
    save(id, { stage: "committing", data: { progress: null, commitSent: true } });
    status = CortexMoveStatus.parse(await json(recordOf(id), movePath(move, "/commit"), { json: {} }));
    return finish(id, status);
  }

  function drive(id: string): Promise<void> {
    const going = driving.get(id);
    if (going) return going;
    clearTimeout(timers.get(id));
    timers.delete(id);
    let again = false;
    const run = step(id)
      .then(() => void attempts.delete(id))
      .catch((error: unknown) => {
        if (closed || !store.moves.get(id)) return;
        if (error instanceof Unreachable) {
          const tries = attempts.get(id) ?? 0;
          attempts.set(id, tries + 1);
          save(id, { stage: "waiting", data: { error: `${error.message}. Trying again.` } });
          const timer = setTimeout(() => void drive(id), RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]).unref();
          timers.set(id, timer);
          return;
        }
        const move = recordOf(id);
        const data = dataOf(move);
        if (!changedAnything(move)) return fail(id, messageOf(error));
        if (!data.aborting) {
          // The board that left has to come back on, which Cortex must agree to first.
          save(id, { data: { aborting: messageOf(error) } });
          again = true;
          return;
        }
        // What to do about a board left archived here, the move screen says by `archivedHere`.
        fail(id, `Couldn't settle the move with Cortex: ${messageOf(error)}`);
      })
      .finally(() => {
        driving.delete(id);
        if (again && !closed) void drive(id);
      });
    driving.set(id, run);
    return run;
  }

  const underway = (): MoveRecord | undefined =>
    store.moves.all("computer").find((m) => {
      if (isMoveOver(m.state as MoveStage)) return false;
      return m.state !== "allowing" || Date.parse(m.createdAt) + ALLOW_MS > now().getTime();
    });

  let starting: Promise<unknown> = Promise.resolve();

  async function begin(boardId: string, input: StartMoveInput): Promise<StartedMove> {
    const parsed = parseCortexAddress(input.cortexUrl);
    if ("error" in parsed) throw new AppError("VALIDATION", parsed.error);
    const record = store.boards.get(boardId);
    if (!record) throw new AppError("NOT_FOUND", "This board isn't on the list");
    const going = underway();
    if (going && going.state !== "allowing") {
      throw new AppError("CONFLICT", "A board is being moved already. Wait for that move to end.");
    }
    if (input.direction === "to-cortex") {
      if (record.archivedAt !== null) throw new AppError("CONFLICT", `"${record.name}" is archived. Restore it first.`);
      const ctx = host.moving.contextOf(boardId);
      const refusals = ctx ? await refusalsOf(ctx, input.direction) : [];
      if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
    }
    await checkCortex(parsed.url, input.direction);
    // Asking again replaces a question the owner never answered, however old.
    for (const asked of store.moves.all("computer").filter((m) => m.state === "allowing")) {
      save(asked.id, { stage: "cancelled", data: { secret: undefined, state: undefined } });
    }
    const secret = randomBytes(32).toString("base64url");
    const state = randomBytes(32).toString("base64url");
    const at = now().toISOString();
    const move: MoveRecord = {
      id: newMoveId(),
      side: "computer",
      direction: input.direction,
      state: "allowing",
      boardId: input.direction === "to-cortex" ? boardId : null,
      newBoardId: null,
      keyHash: null,
      data: {
        cortexUrl: parsed.url,
        boardName: input.direction === "to-cortex" ? record.name : null,
        deleteOld: input.deleteOld,
        secret,
        state,
        progress: null,
        error: null,
        refusals: [],
      } satisfies ComputerData,
      createdAt: at,
      updatedAt: at,
    };
    store.write(() => store.moves.put(move));
    const query = new URLSearchParams({
      challenge: challengeOf(secret),
      port: String(deps.port()),
      state,
      computer: hostname().slice(0, 60) || "this computer",
      direction: input.direction,
      board: input.direction === "to-cortex" ? record.name : "",
      deleteOld: input.deleteOld ? "1" : "0",
    });
    return { move: viewOf(move), allowUrl: `${parsed.url}${MOVE_ALLOW_PATH}?${query.toString()}` };
  }

  const service: ComputerMoves = {
    async preview(boardId, direction) {
      const ctx = host.moving.contextOf(boardId);
      const record = store.boards.get(boardId);
      if (!ctx || !record) throw new AppError("NOT_FOUND", "This board can't be read");
      const dump = ctx.services.backup.dump();
      const images = boardImages(dump, host.moving.attachmentsDirOf(boardId));
      const last = store.moves.all("computer")[0];
      return {
        board: { id: record.id, name: record.name, color: record.color },
        refusals: direction === "to-cortex" ? await refusalsOf(ctx, direction) : [],
        counts: {
          tasks: dump.tasks.filter((b) => b.task.deleted_at == null).length,
          projects: dump.projects.length,
          images: images.images.length,
        },
        missingImages: images.missing,
        withoutRepository: dump.projects
          // The General project holds work of no repository, and agents name it by `general`.
          .filter((p) => !p.repository && !p.workspace_root && p.id !== generalOf(dump))
          .map((p) => ({ id: String(p.id), title: String(p.title) })),
        cortexUrl: last ? dataOf(last).cortexUrl : null,
      };
    },

    start(boardId, input) {
      // One at a time, so a double click finds the first and replaces it rather than asking twice.
      const turn = starting.then(() => begin(boardId, input));
      starting = turn.catch(() => {});
      return turn;
    },

    async allowed({ state, code, error }) {
      const move = state
        ? store.moves.all("computer").find((m) => m.state === "allowing" && dataOf(m).state === state)
        : undefined;
      if (!move) return null;
      if (error || !code) {
        save(move.id, { stage: "cancelled", data: { secret: undefined, state: undefined } });
        return viewOf(recordOf(move.id));
      }
      // An old tab answered after the owner's ten minutes: that move is over, and another may be under way.
      if (Date.parse(move.createdAt) + ALLOW_MS <= now().getTime()) {
        save(move.id, {
          stage: "failed",
          data: {
            error: "The yes came after the ten minutes the move waits for. Start the move again from the board.",
            secret: undefined,
            state: undefined,
          },
        });
        return viewOf(recordOf(move.id));
      }
      const data = dataOf(move);
      const res = await deps
        .fetch(`${data.cortexUrl}${MOVE_KEY_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, secret: data.secret }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        })
        .catch((cause: unknown) => {
          throw new AppError("CONFLICT", `Couldn't reach ${data.cortexUrl}: ${messageOf(cause)}`);
        });
      const key = MoveKey.safeParse(res.ok ? await res.json() : null);
      // While the key was traded, the owner may have started another move, or the same yes landed twice.
      const latest = recordOf(move.id);
      if (latest.state !== "allowing" || dataOf(latest).state !== state) return viewOf(latest);
      if (!key.success) {
        save(move.id, {
          stage: "failed",
          data: { error: "Cortex didn't take the answer. Start the move again.", secret: undefined },
        });
        return viewOf(recordOf(move.id));
      }
      save(move.id, {
        stage: "checking",
        data: {
          secret: undefined,
          state: undefined,
          key: key.data.key,
          cortexMoveId: key.data.moveId,
          deleteOld: key.data.deleteOld,
          ...(key.data.board ? { boardName: key.data.board.name } : {}),
        },
      });
      void drive(move.id);
      return viewOf(recordOf(move.id));
    },

    current() {
      // A migration's moves are its screen's (migration.ts), not the move screen's.
      const move = store.moves.all("computer").find((m) => !dataOf(m).dismissed && !dataOf(m).migration);
      return move ? viewOf(move) : null;
    },
    get: (id) => viewOf(recordOf(id)),

    retry(id) {
      const move = recordOf(id);
      if (move.state !== "waiting") throw new AppError("CONFLICT", "Only a move waiting for Cortex can be tried again");
      void drive(id);
      return viewOf(recordOf(id));
    },

    async cancel(id) {
      const move = recordOf(id);
      if (isMoveOver(move.state as MoveStage)) return viewOf(move);
      if (move.state === "allowing" || (!dataOf(move).key && !dataOf(move).archived)) {
        save(id, { stage: "cancelled", data: { secret: undefined, state: undefined } });
        return viewOf(recordOf(id));
      }
      if (move.state === "finishing" || move.state === "committing") {
        throw new AppError("CONFLICT", "The move is being finished, so it can't be cancelled now");
      }
      save(id, { data: { aborting: "cancelled" } });
      // A step under way stops at its next part; otherwise one starts now. The move screen follows it.
      if (!driving.has(id)) void drive(id);
      return viewOf(recordOf(id));
    },

    dismiss(id) {
      const move = recordOf(id);
      if (!isMoveOver(move.state as MoveStage)) throw new AppError("CONFLICT", "The move hasn't ended yet");
      save(id, { data: { dismissed: true } });
    },

    restoredWhileMoving(boardId) {
      const move = store.moves
        .all("computer")
        .find((m) => m.boardId === boardId && !isMoveOver(m.state as MoveStage) && m.state !== "allowing");
      if (!move) return;
      // A commit whose answer was lost may have listed the board on Cortex all the same: the move settles first.
      if (move.state === "finishing" || move.state === "committing" || dataOf(move).commitSent) {
        throw new AppError(
          "CONFLICT",
          "The board may be running on Cortex already, so it can't be turned back on now. Wait for the move to end.",
        );
      }
      save(move.id, { data: { aborting: "You turned the board back on here" } });
      if (!driving.has(move.id)) void drive(move.id);
    },

    resume() {
      for (const move of store.moves.all("computer")) {
        if (isMoveOver(move.state as MoveStage)) continue;
        if (move.state === "allowing") {
          if (Date.parse(move.createdAt) + ALLOW_MS <= now().getTime()) save(move.id, { stage: "cancelled" });
          continue;
        }
        // A migration's boards move one after the other: one not past its checks has changed nothing yet, and the
        // migration starts it in its turn.
        if (move.state === "checking" && dataOf(move).kind === "migration") continue;
        void drive(move.id);
      }
    },

    async idle() {
      while (driving.size > 0) await Promise.allSettled(driving.values());
    },

    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },

    driveMove(id) {
      void drive(id);
    },
    onOver: null,
    originsOf: (projects) => origins(projects),
    checkCortex: (url, direction) => checkCortex(url, direction),
  };

  /** Refuses a Cortex that can't take part: unreachable, not a Cortex, or too old or too new for this board. */
  async function checkCortex(url: string, direction: StartMoveInput["direction"]): Promise<void> {
    let res: Response;
    try {
      res = await deps.fetch(`${url}${MOVE_HELLO_PATH}`, { signal: AbortSignal.timeout(15_000), redirect: "manual" });
    } catch (error) {
      throw new AppError(
        "CONFLICT",
        `Couldn't reach ${url}: ${messageOf(error)}. Check the address, and that Cortex is running.`,
        { refusals: [{ kind: "unreachable", message: `Couldn't reach ${url}`, items: [messageOf(error)] }] },
      );
    }
    const hello = MoveHello.safeParse(res.ok ? await res.json().catch(() => null) : null);
    const update = (side: "Cortex" | "this computer's app", why: string): never => {
      const message = `${why} Update ${side}, then move the board.`;
      throw new AppError("CONFLICT", message, { refusals: [{ kind: "version", message, items: [] }] });
    };
    if (!hello.success) update("Cortex", `${url} doesn't move boards yet, or isn't a Cortex.`);
    const theirs = hello.data!;
    if (theirs.protocol < MOVE_PROTOCOL) update("Cortex", "Cortex moves boards an older way.");
    if (theirs.protocol > MOVE_PROTOCOL) update("this computer's app", "Cortex moves boards a newer way.");
    const ours = migrationNames().at(-1)!;
    if (direction === "to-cortex" && schemaIndex(theirs.schemaVersion) < schemaIndex(ours)) {
      update("Cortex", "Cortex is older than this board.");
    }
    if (direction === "from-cortex" && !migrationNames().includes(theirs.schemaVersion)) {
      update("this computer's app", "The boards on Cortex are newer than this app.");
    }
  }

  return service;
}
