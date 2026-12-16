import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MOVE_CODE_MS,
  MOVE_COPY_MS,
  MOVE_FINISH_MS,
  MoveManifest,
  type BoardDump,
  type MigrationExtras,
  type BoardMoveRefusal,
  type CortexMoveState,
  type CortexMoveStatus,
  type MoveAllowRequest,
  type MoveExport,
  type MoveKey,
  type MoveKind,
  type NewJoinCode,
  type Requester,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { MoveRecord } from "../db/repos/moves.ts";
import { AppError } from "../errors.ts";
import { joinAddressOf } from "../http/addresses.ts";
import { isConnected } from "../serverMoves/runners.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { assertCloudDump, upgradeDump, upgradeMigration } from "../services/backup/restore.ts";
import { moveRefusals } from "./checks.ts";
import { combinedProjects, fitForCortex, fitMigration, projectsOfDump } from "./fit.ts";
import {
  assembledDump,
  assembledMigration,
  boardImages,
  buildBoard,
  dumpParts,
  partsDir,
  removeParts,
  stillMissing,
  writeDumpPart,
  writeImage,
} from "./parts.ts";

// A cloud server's side of a move (ADR 0037, docs/features/board-moves.md). It answers the computer, which makes every
// call with the key the owner's yes gave it. Every step can be asked again and answers as it did the first time, and a
// move that isn't committed within the hour is cancelled here, whatever the computer heard.

/** What Cortex keeps of a move beside the columns. */
interface CortexData {
  computer: string;
  deleteOld: boolean;
  by: Requester;
  copyUntil: string;
  finishBy: string;
  manifest?: MoveManifest;
  /** Why it was cancelled, or why the old board wasn't deleted. */
  why?: string;
  board?: { name: string; color: number };
  /** Moving from here: the board is archived for this move, which turns it back on if it doesn't commit. */
  left?: boolean;
  /** Absent before migrations: a `move`. */
  kind?: MoveKind;
  /** A migration's: the new board's id for each project of the old one, the combined ones included. */
  projects?: Record<string, string>;
  /** A migration's: the checkouts on this computer's runner that couldn't be set, each in a sentence. */
  checkouts?: string[];
  /** A migration's: the folders not set yet, tried again once this computer's runner is one of the machines here. */
  unplaced?: Array<{ projectId: string; folder: string }>;
  /** A migration's: until when its key may ask for join codes for the computer's machines. */
  pointUntil?: string;
}

/** How long a migrated board's key can ask for its machines' join codes: the owner points them the same day. */
const POINT_MS = 24 * 60 * 60_000;

interface PendingCode {
  challenge: string;
  request: MoveAllowRequest;
  by: Requester;
  boardId: string | null;
  expiresAt: number;
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");
const keyHashOf = (key: string) => createHash("sha256").update(key).digest("hex");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The refusals `leave` names, when that is why it threw. */
export const refusalsIn = (error: unknown): BoardMoveRefusal[] | null => {
  const details = error instanceof AppError ? (error.details as { refusals?: unknown } | undefined) : undefined;
  return Array.isArray(details?.refusals) ? (details.refusals as BoardMoveRefusal[]) : null;
};

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newMoveId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");

export interface CortexMoves {
  /** The owner's yes, from their signed-in browser: a code for the computer, good once for a minute. */
  allow(request: MoveAllowRequest, owner: Requester, boardId: string | null): string;
  /** The code and the secret whose hash was the challenge, for the move key; null for any other pair. Spends the code. */
  trade(code: string, secret: string): MoveKey | null;
  /** The move `key` opens, when it is the move `id`. */
  opened(id: string, key: string): MoveRecord | null;
  status(move: MoveRecord): CortexMoveStatus;
  /** Moving here: what the computer will send. Sent again before the board is built, it replaces the last. */
  expect(move: MoveRecord, manifest: MoveManifest): { parts: number[]; images: string[] };
  part(move: MoveRecord, index: number, bytes: Uint8Array): void;
  image(move: MoveRecord, path: string, bytes: Uint8Array): void;
  /** Builds the board apart and checks it; it isn't on the list until `commit`. */
  build(move: MoveRecord): Promise<CortexMoveStatus>;
  /** Moving from here: archives the board and gives what to fetch, or what is in the way. */
  export(move: MoveRecord): Promise<MoveExport>;
  readPart(move: MoveRecord, index: number): Buffer;
  readImage(move: MoveRecord, path: string): Buffer;
  /** The move is done: the new board goes on the list here, or the one that left stays off. Asked again, the same. */
  commit(move: MoveRecord): Promise<CortexMoveStatus>;
  /** Ends a move that isn't committed: the board built here goes, the one archived to leave runs again. */
  cancel(move: MoveRecord, why: string): Promise<CortexMoveStatus>;
  /** The owner turned a board back on while it was leaving. */
  restoredWhileMoving(boardId: string): void;
  /** Cancels what wasn't committed in time, and forgets moves whose keys are past use. */
  sweep(): Promise<void>;
  /**
   * A migration's, once its board is on the list: a code for one of the old server's machines to join this server with
   * (#399). Each code cancels the one before it, so the computer asks for one per machine as it points each.
   */
  joinCode(move: MoveRecord): NewJoinCode;
  /**
   * A migration's, once its board is on the list: sets the computer's folders it couldn't set at the commit, now that the
   * computer's runner joined. Waits a little for the runner to connect, which it does within seconds of joining.
   */
  checkouts(move: MoveRecord): Promise<CortexMoveStatus>;
}

/** How long Cortex waits for the computer's runner to connect after it joined, before it says the folders wait. */
const CHECKOUTS_WAIT_MS = 30_000;

export function createCortexMoves(
  host: BoardHost,
  {
    log,
    now,
    ownRunner = () => null,
    checkoutsWaitMs = CHECKOUTS_WAIT_MS,
  }: {
    log: Logger;
    now: () => Date;
    /** This Cortex's own runner, on the computer it runs on. */
    ownRunner?: () => string | null;
    checkoutsWaitMs?: number;
  },
): CortexMoves {
  const { store } = host;
  const codes = new Map<string, PendingCode>();
  const dataOf = (move: MoveRecord) => move.data as unknown as CortexData;
  const save = (move: MoveRecord, change: Partial<MoveRecord> & { data?: CortexData }): MoveRecord => {
    const next = { ...move, ...change, updatedAt: now().toISOString() };
    store.write(() => store.moves.put(next));
    return next;
  };
  const fresh = (move: MoveRecord): MoveRecord => store.moves.get(move.id) ?? move;
  /** Where another computer gets an answer from this Cortex, as its Add machine shows it. */
  const machineUrl = (): string | null => {
    const address = joinAddressOf(host.config);
    return address.listens ? address.url : null;
  };
  /**
   * The machine here the computer's folders are on: one of its runners that joined, else this Cortex's own runner when
   * the computer is the one it runs on.
   */
  const folderMachineOf = (manifest: MoveManifest | undefined): string | null => {
    const runners = [...(manifest?.runners ?? []), ...(manifest?.sameComputer ? [ownRunner()] : [])];
    return runners.map((id) => (id ? store.machines.byInstance(id)?.id : undefined)).find(Boolean) ?? null;
  };
  const parts = (move: MoveRecord) => partsDir(host.config.homeDir, move.id);
  const requireState = (move: MoveRecord, ...states: CortexMoveState[]): void => {
    if (states.includes(move.state as CortexMoveState)) return;
    const why = dataOf(move).why;
    throw new AppError(
      "CONFLICT",
      move.state === "cancelled"
        ? `The move was cancelled${why ? `: ${why}` : ""}`
        : `The move can't do that now: it is ${move.state}`,
    );
  };
  const copying = (move: MoveRecord): void => {
    if (Date.parse(dataOf(move).copyUntil) <= now().getTime()) {
      throw new AppError("CONFLICT", "The move's hour is over. Start it again on the computer.");
    }
  };
  const manifestOf = (move: MoveRecord): MoveManifest => {
    const manifest = dataOf(move).manifest;
    if (!manifest) throw new AppError("CONFLICT", "The move has nothing to copy yet");
    return manifest;
  };

  /**
   * A migration's folders on the computer, on its runner here (#399): a project of a repository gets its folder as the
   * checkout there, one with none becomes that folder on it. What can't be set yet is kept, to be tried again once the
   * runner joined, and said in a sentence: the owner sets it here otherwise.
   */
  async function placeFolders(move: MoveRecord, wanted: Array<{ projectId: string; folder: string }>): Promise<void> {
    const data = dataOf(move);
    const ctx = move.newBoardId ? host.moving.contextOf(move.newBoardId) : null;
    if (wanted.length === 0 || !ctx) return;
    const machineId = folderMachineOf(data.manifest);
    const notes: string[] = [];
    const unplaced: Array<{ projectId: string; folder: string }> = [];
    const seen = new Set<string>();
    // A project combined into another comes after the one kept, whose own folder wins.
    const ordered = [...wanted].sort(
      (a, b) =>
        Number((data.projects?.[a.projectId] ?? a.projectId) !== a.projectId) -
        Number((data.projects?.[b.projectId] ?? b.projectId) !== b.projectId),
    );
    for (const entry of ordered) {
      const id = data.projects?.[entry.projectId] ?? entry.projectId;
      if (seen.has(id)) continue;
      seen.add(id);
      const { folder } = entry;
      const project = ctx.services.projects.list({ includeArchived: true }).find((p) => p.id === id);
      if (!project || (!project.repository && project.onMachine)) continue;
      if (!machineId) {
        notes.push(`${folder}: this computer's runner isn't one of Cortex's machines yet`);
        unplaced.push(entry);
        continue;
      }
      try {
        if (project.repository) {
          const check = await ctx.integrations.machineProjects.set(machineId, id, folder);
          if (!check.ok) notes.push(`${folder}: ${check.error ?? "it can't be the checkout"}`);
        } else {
          ctx.services.projects.update(id, { onMachine: { machineId, folder } });
        }
      } catch (error) {
        notes.push(`${folder}: ${messageOf(error)}`);
      }
    }
    const latest = fresh(move);
    save(latest, { data: { ...dataOf(latest), checkouts: notes, unplaced } });
    if (notes.length > 0) log.warn(`[moves] some folders of the migrated board weren't set: ${notes.join("; ")}`);
  }

  const service: CortexMoves = {
    allow(request, owner, boardId) {
      for (const [code, pending] of codes) if (pending.expiresAt <= now().getTime()) codes.delete(code);
      const code = randomBytes(24).toString("base64url");
      codes.set(code, {
        challenge: request.challenge,
        request,
        by: owner,
        boardId,
        expiresAt: now().getTime() + MOVE_CODE_MS,
      });
      return code;
    },

    trade(code, secret) {
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || pending.expiresAt <= now().getTime() || !same(hashOf(secret), pending.challenge)) return null;
      const { request, by, boardId } = pending;
      const at = now();
      const board = boardId ? store.boards.get(boardId) : null;
      // A migration's one yes covers each of its boards, which move one after another, each with a key of its own.
      const migration = request.kind === "migration" && request.direction === "to-cortex";
      const made = Array.from({ length: migration ? request.boards : 1 }, () => {
        const key = randomBytes(32).toString("base64url");
        const move: MoveRecord = {
          id: newMoveId(),
          side: "cortex",
          direction: request.direction,
          state: "allowed",
          boardId,
          newBoardId: null,
          keyHash: keyHashOf(key),
          data: {
            computer: request.computer,
            deleteOld: request.deleteOld === "1",
            by,
            // A migration's boards wait their turn: each has its hour once it starts (`expect`), and the last can
            // only start once those before it had theirs.
            copyUntil: new Date(at.getTime() + MOVE_COPY_MS * (migration ? request.boards : 1)).toISOString(),
            finishBy: new Date(at.getTime() + MOVE_FINISH_MS).toISOString(),
            kind: migration ? "migration" : "move",
          } satisfies CortexData,
          createdAt: at.toISOString(),
          updatedAt: at.toISOString(),
        };
        return { move, key };
      });
      store.write(() => {
        for (const { move } of made) store.moves.put(move);
      });
      const [first, ...more] = made as [(typeof made)[number], ...typeof made];
      logInfo(
        log,
        "moves",
        migration
          ? `the owner allowed a migration of ${made.length} board(s) from ${request.computer}`
          : `the owner allowed a move ${request.direction} with ${request.computer}`,
      );
      return {
        moveId: first.move.id,
        key: first.key,
        direction: first.move.direction,
        board: board ? { id: board.id, name: board.name, color: board.color } : null,
        deleteOld: request.deleteOld === "1",
        copyUntil: dataOf(first.move).copyUntil,
        more: more.map(({ move, key }) => ({ moveId: move.id, key })),
      };
    },

    opened(id, key) {
      const move = store.moves.byKeyHash(keyHashOf(key));
      if (!move || move.id !== id || move.side !== "cortex") return null;
      return Date.parse(dataOf(move).finishBy) > now().getTime() ? move : null;
    },

    status(move) {
      const data = dataOf(move);
      const boardId = move.direction === "to-cortex" ? move.newBoardId : move.boardId;
      const record = boardId && move.state !== "cancelled" ? store.boards.get(boardId) : null;
      const listed = record ? host.list().find((b) => b.id === record.id) : undefined;
      return {
        id: move.id,
        direction: move.direction,
        state: move.state as CortexMoveState,
        board: record && listed ? { id: record.id, name: record.name, color: record.color, path: listed.path } : null,
        why: data.why ?? null,
        checkouts: data.checkouts ?? [],
        machineUrl: data.kind === "migration" ? machineUrl() : null,
        machineListens: data.kind === "migration" && joinAddressOf(host.config).listens,
      };
    },

    expect(move, manifest) {
      if (move.direction !== "to-cortex") throw new AppError("CONFLICT", "This move fetches a board from here");
      requireState(move, "allowed");
      copying(move);
      const parsed = MoveManifest.parse(manifest);
      const data = dataOf(move);
      const before = data.manifest;
      // Another board than the one parts came for: what came is of no use.
      if (before && before.dumpSha256 !== parsed.dumpSha256) removeParts(parts(move));
      const copyUntil =
        data.kind === "migration" && !before ? new Date(now().getTime() + MOVE_COPY_MS).toISOString() : data.copyUntil;
      const next = save(move, { data: { ...data, manifest: parsed, board: parsed.board, copyUntil } });
      return stillMissing(parts(next), parsed);
    },

    part(move, index, bytes) {
      requireState(move, "allowed");
      copying(move);
      writeDumpPart(parts(move), index, manifestOf(move), bytes);
    },

    image(move, path, bytes) {
      requireState(move, "allowed");
      copying(move);
      writeImage(parts(move), path, manifestOf(move), bytes);
    },

    async build(move) {
      if (move.state === "built" || move.state === "committed") return service.status(move);
      requireState(move, "allowed");
      copying(move);
      const manifest = manifestOf(move);
      const dir = parts(move);
      const data = dataOf(move);
      const migration = data.kind === "migration";
      let dump: BoardDump;
      let extras: MigrationExtras | null = null;
      let projects: Record<string, string> | undefined;
      if (migration) {
        // Upgraded together, then fitted: projects of one repository combined, machines' numbers made the board's.
        const arrived = assembledMigration(dir, manifest);
        const upgraded = upgradeMigration(arrived.dump, arrived.extras);
        const into = combinedProjects(projectsOfDump(upgraded.dump));
        projects = Object.fromEntries(
          upgraded.dump.projects.map((p) => [String(p.id), into.get(String(p.id))?.id ?? String(p.id)]),
        );
        const fitted = fitMigration(upgraded.dump, upgraded.extras, {
          board: manifest.board.name,
          at: now().toISOString(),
        });
        dump = fitted.dump;
        extras = fitted.extras;
      } else {
        dump = upgradeDump(assembledDump(dir, manifest));
      }
      // Its projects have lost their folders below; two of one repository can't both be found by it here.
      assertCloudDump({ ...dump, projects: dump.projects.map((p) => ({ ...p, workspace_root: null })) });
      // The computer's folders are on whichever of its runners is one of this server's machines.
      dump = fitForCortex(dump, {
        origins: new Map(),
        folderMachine: folderMachineOf(manifest),
        by: data.by,
        at: now().toISOString(),
        keepApprovals: migration,
      });
      // A build the server stopped in the middle of left its board behind; it is never listed, so it goes.
      if (move.newBoardId) host.moving.dropStaged(move.newBoardId);
      const staged = host.moving.stage();
      move = save(fresh(move), {
        newBoardId: staged.id,
        ...(projects ? { data: { ...dataOf(fresh(move)), projects } } : {}),
      });
      try {
        buildBoard(dump, staged, { imagesFrom: join(dir, "images"), images: manifest.images, extras });
        // Opened once now, so a board that can't run fails the build rather than the commit.
        host.moving.checkStaged(staged.id);
      } catch (error) {
        host.moving.dropStaged(staged.id);
        save(fresh(move), { newBoardId: null });
        throw error;
      }
      const built = save(fresh(move), { state: "built" });
      removeParts(dir);
      logInfo(log, "moves", `built the board ${manifest.board.name} from ${data.computer}, not listed yet`);
      return service.status(built);
    },

    async export(move) {
      if (move.direction !== "from-cortex" || !move.boardId) {
        throw new AppError("CONFLICT", "This move sends a board here");
      }
      const data = dataOf(move);
      if (move.state === "exported" && data.manifest) return { ok: true, manifest: data.manifest };
      requireState(move, "allowed");
      copying(move);
      const ctx = host.moving.contextOf(move.boardId);
      if (!ctx) throw new AppError("NOT_FOUND", "The board to move isn't here any more");
      const boardId = move.boardId;
      // Asked again after a restart or a lost answer, the board this move archived is still archived for it. `left` is
      // kept before the board goes off, so a stop in between still finds it this move's.
      const ours = data.left === true && store.boards.get(boardId)?.moved?.state === "moving";
      if (!ours) {
        const refusals = moveRefusals(ctx, move.direction);
        if (refusals.length > 0) return { ok: false, refusals };
        move = save(fresh(move), { data: { ...data, left: true } });
        try {
          await host.moving.leave(boardId, { to: data.computer, direction: move.direction });
        } catch (error) {
          save(fresh(move), { data: { ...dataOf(fresh(move)), left: false } });
          const again = refusalsIn(error);
          if (again) return { ok: false, refusals: again };
          throw error;
        }
      }
      try {
        const left = host.moving.contextOf(boardId)!;
        const dump = left.services.backup.dump();
        const { parts: pieces, bytes, sha256 } = dumpParts(dump);
        const record = store.boards.get(boardId)!;
        const manifest: MoveManifest = {
          board: { name: record.name, color: record.color },
          dumpBytes: bytes,
          dumpSha256: sha256,
          parts: pieces.length,
          images: boardImages(dump, host.moving.attachmentsDirOf(boardId)).images,
          folderMachines: [
            ...new Set(dump.projects.flatMap((p) => (p.machine_id ? [String(p.machine_id)] : []))),
          ].flatMap((id) => {
            const machine = store.machines.get(id);
            return machine ? [{ id, instanceId: machine.instanceId }] : [];
          }),
        };
        const dir = parts(move);
        pieces.forEach((piece, index) => writeDumpPart(dir, index, manifest, piece));
        save(fresh(move), { state: "exported", data: { ...dataOf(fresh(move)), manifest } });
        logInfo(log, "moves", `archived ${record.name} to move it to ${data.computer}`);
        return { ok: true, manifest };
      } catch (error) {
        // Nothing was sent: the board runs again, and asking again archives it again.
        await host.moving.stay(boardId);
        removeParts(parts(move));
        save(fresh(move), { data: { ...dataOf(fresh(move)), left: false } });
        throw error;
      }
    },

    readPart(move, index) {
      requireState(move, "exported");
      const manifest = manifestOf(move);
      if (!Number.isInteger(index) || index < 0 || index >= manifest.parts) {
        throw new AppError("NOT_FOUND", `There is no part ${index}`);
      }
      return readFileSync(join(parts(move), "dump", String(index)));
    },

    readImage(move, path) {
      requireState(move, "exported");
      const image = manifestOf(move).images.find((i) => i.path === path);
      if (!image || !move.boardId || !store.boards.get(move.boardId)) {
        throw new AppError("NOT_FOUND", `The move has no image ${path}`);
      }
      return readFileSync(join(host.moving.attachmentsDirOf(move.boardId), image.path));
    },

    async commit(move) {
      if (move.state === "committed") return service.status(move);
      const data = dataOf(move);
      if (move.direction === "to-cortex") {
        requireState(move, "built");
        await host.moving.listStaged(move.newBoardId!, data.board ?? { name: "Moved board", color: 210 });
        const pointUntil = new Date(now().getTime() + POINT_MS).toISOString();
        const done = save(fresh(move), {
          state: "committed",
          ...(data.kind === "migration" ? { data: { ...dataOf(fresh(move)), pointUntil } } : {}),
        });
        logInfo(log, "moves", `the board from ${data.computer} is on the list`);
        if (data.kind === "migration") await placeFolders(fresh(done), data.manifest?.migration?.checkouts ?? []);
        return service.status(fresh(done));
      }
      requireState(move, "exported");
      const done = save(fresh(move), { state: "committed" });
      host.moving.left(move.boardId!, data.computer);
      removeParts(parts(move));
      if (data.deleteOld) {
        try {
          await host.moving.removeLeft(move.boardId!);
        } catch (error) {
          const why = `The board here wasn't deleted, and stays archived: ${messageOf(error)}`;
          return service.status(save(fresh(done), { data: { ...data, why } }));
        }
      }
      logInfo(log, "moves", `the board moved to ${data.computer}`);
      return service.status(fresh(done));
    },

    async cancel(move, why) {
      if (move.state === "cancelled") return service.status(move);
      if (move.state === "committed") throw new AppError("CONFLICT", "The move is done, so it can't be cancelled");
      const data = dataOf(move);
      const ended = save(move, { state: "cancelled", data: { ...data, why } });
      removeParts(parts(move));
      if (move.direction === "to-cortex" && move.newBoardId) host.moving.dropStaged(move.newBoardId);
      if (move.direction === "from-cortex" && (move.state === "exported" || data.left) && move.boardId) {
        await host.moving.stay(move.boardId);
      }
      logInfo(log, "moves", `a move with ${data.computer} was cancelled: ${why}`);
      return service.status(ended);
    },

    restoredWhileMoving(boardId) {
      const move = store.moves
        .all("cortex")
        .find(
          (m) =>
            m.boardId === boardId &&
            m.direction === "from-cortex" &&
            (m.state === "exported" || (m.state === "allowed" && dataOf(m).left === true)),
        );
      if (!move) return;
      save(move, { state: "cancelled", data: { ...dataOf(move), why: "The owner turned the board back on here" } });
      removeParts(parts(move));
    },

    joinCode(move) {
      if (dataOf(move).kind !== "migration") throw new AppError("CONFLICT", "Only a migration points machines here");
      requireState(move, "committed");
      // The key outlives the migration for days; it makes join codes, each cancelling the owner's, only that day.
      const until = dataOf(move).pointUntil;
      if (!until || Date.parse(until) <= now().getTime()) {
        throw new AppError(
          "CONFLICT",
          "The migration's day to point machines is over. Add them in Machines with a code.",
        );
      }
      const ctx = move.newBoardId ? host.moving.contextOf(move.newBoardId) : null;
      if (!ctx) throw new AppError("NOT_FOUND", "The migrated board isn't here any more");
      logInfo(log, "moves", `a join code for a machine of ${dataOf(move).computer}`);
      return ctx.services.joinCodes.create();
    },

    async checkouts(move) {
      if (dataOf(move).kind !== "migration") throw new AppError("CONFLICT", "Only a migration sets folders here");
      requireState(move, "committed");
      const { unplaced = [], manifest } = dataOf(move);
      if (unplaced.length === 0) return service.status(move);
      // The runner joined with a code a moment ago: it connects within seconds, then says what it can do, and only then
      // can a folder be set on it.
      const until = now().getTime() + checkoutsWaitMs;
      const board = move.newBoardId ? host.moving.contextOf(move.newBoardId) : null;
      const ready = () => {
        const id = folderMachineOf(manifest);
        const machine = id ? store.machines.get(id) : null;
        return (
          machine !== null &&
          board !== null &&
          isConnected(host, machine) &&
          board.integrations.fleet.can(machine.id, "checkouts") !== null
        );
      };
      while (!ready() && now().getTime() < until) await new Promise((resolve) => setTimeout(resolve, 100));
      await placeFolders(fresh(move), unplaced);
      return service.status(fresh(move));
    },

    async sweep() {
      const at = now().getTime();
      for (const move of store.moves.all("cortex")) {
        const data = dataOf(move);
        if (Date.parse(data.finishBy) <= at) {
          store.write(() => store.moves.delete(move.id));
          removeParts(parts(move));
          continue;
        }
        const open = move.state === "allowed" || move.state === "built" || move.state === "exported";
        if (open && Date.parse(data.copyUntil) <= at) {
          await service.cancel(move, "It wasn't finished within the hour").catch((error: unknown) => {
            log.warn(`[moves] couldn't cancel a move that ran out of time: ${messageOf(error)}`);
          });
        }
      }
    },
  };
  return service;
}
