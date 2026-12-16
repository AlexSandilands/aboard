import { createHash, randomBytes, randomInt } from "node:crypto";
import { hostname } from "node:os";
import {
  isMigrationOver,
  isMoveOver,
  MIGRATION_MAX_BOARDS,
  MOVE_ALLOW_PATH,
  MOVE_KEY_PATH,
  MOVES_PATH,
  MoveKey,
  NewJoinCode,
  parseCortexAddress,
  SERVER_LAUNCHER_NAME,
  JoinServerResult,
  FLEET_JOIN_SERVER_PATH,
  MOVE_JOIN_CODE_PATH,
  MOVE_CHECKOUTS_PATH,
  CortexMoveStatus,
  brandEnv,
  type JoinServerNotice,
  type MigratedMachine,
  type MigrationBoard,
  type MigrationMachine,
  type MigrationPreview,
  type MigrationProject,
  type MigrationStage,
  type MigrationView,
  type MoveStage,
  type StartedMigration,
  type StartMigrationInput,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { MoveRecord } from "../db/repos/moves.ts";
import { AppError } from "../errors.ts";
import { isOwnComputer } from "../http/addresses.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { isConnected, machinesOf, requestMachine } from "../serverMoves/runners.ts";
import { held, moveRefusals, refusalText } from "./checks.ts";
import type { ComputerMoves } from "./computerSide.ts";
import { combinedProjects } from "./fit.ts";
import { boardImages } from "./parts.ts";

// Migrating an old local board server into a Cortex (#399, docs/features/board-moves.md#migrating-into-cortex). It is
// a board move of each board here in turn (ADR 0037), of the `migration` kind, under one yes of the owner's: Cortex makes
// a move and a key for each board. Once every board is on Cortex, the machines this server had are pointed at it. The
// old boards stay here, archived and read-only, until the owner removes them.

/** Where the migration is kept, in `server.sqlite`'s settings: a server migrates once, so there is one. */
const MIGRATION_KEY = "migration";

/** How long the owner has to answer in the browser, as for a move. */
const ALLOW_MS = 10 * 60_000;
const CALL_TIMEOUT_MS = 60_000;

interface MigrationRecord {
  id: string;
  cortexUrl: string;
  stage: MigrationStage;
  /** The boards it was started for, in order. */
  boardIds: string[];
  boardNames: string[];
  /** While waiting for the owner's yes. */
  secret?: string;
  state?: string;
  /** The moves of the boards, in order, once the owner said yes. */
  moveIds: string[];
  /** Earlier migrations' moves whose old boards are still here: Remove old data removes theirs too. */
  earlierMoveIds?: string[];
  machines: MigratedMachine[];
  error: string | null;
  oldRemoved: boolean;
  dismissed?: boolean;
  createdAt: string;
  updatedAt: string;
}

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (): string => Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
const challengeOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

export interface Migration {
  preview(): Promise<MigrationPreview>;
  /** Checks every board and Cortex, and makes the address the owner opens to allow the migration. */
  start(input: StartMigrationInput): Promise<StartedMigration>;
  /** Cortex's answer, as the owner's browser brings it back; null when it isn't this migration's. */
  allowed(answer: { state?: string; code?: string; error?: string }): Promise<MigrationView | null>;
  current(): MigrationView | null;
  /** Tries the board that waits for Cortex again now. */
  retry(): MigrationView;
  /** Cancels the board moving now and those after it. Boards already on Cortex stay there. */
  cancel(): Promise<MigrationView>;
  /** Points the machines that weren't reached at Cortex again. */
  machinesAgain(): Promise<MigrationView>;
  /** Deletes the archived copies here of the boards that moved, once the owner has checked them on Cortex. */
  removeOld(): Promise<MigrationView>;
  dismiss(): void;
  /**
   * The boards here are archived for the migration, but their machines may still connect to them: until the owner
   * dismisses it, the machines step reaches a machine only over its connection.
   */
  keepsMachines(): boolean;
  /** Carries on after a restart: the boards' moves resume by themselves, the machines' step here. */
  resume(): void;
  /** Settles once nothing is under way; for tests. */
  idle(): Promise<void>;
}

export function createMigration(
  host: BoardHost,
  computer: ComputerMoves,
  deps: {
    fetch: typeof fetch;
    log: Logger;
    now: () => Date;
    port: () => number;
    /** This server's own runner, which goes with it rather than joining Cortex. */
    ownRunner: () => string | null;
    /** The installs of this computer's runners, which have its folders and reach Cortex as this computer does. */
    runners: () => string[];
  },
): Migration {
  const { store } = host;
  const { log, now } = deps;
  let working: Promise<unknown> = Promise.resolve();
  /** Runs one change of the migration at a time, in order. */
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = working.then(work);
    working = turn.catch(() => {});
    return turn;
  };

  const read = (): MigrationRecord | null => (store.settings.get(MIGRATION_KEY) as MigrationRecord | undefined) ?? null;
  const save = (change: Partial<MigrationRecord>): MigrationRecord => {
    const record = read();
    if (!record) throw new AppError("NOT_FOUND", "No migration");
    const next = { ...record, ...change, updatedAt: now().toISOString() };
    store.write(() => store.settings.set(MIGRATION_KEY, next));
    return next;
  };

  /** The archived copies here of the boards that moved, this migration's and earlier ones', for Remove old data. */
  const oldBoardsOf = (record: MigrationRecord) => {
    // A board turned back on and migrated again has a move in each migration: it is one old copy.
    const boards = new Map<string, NonNullable<ReturnType<typeof store.boards.get>>>();
    for (const id of [...(record.earlierMoveIds ?? []), ...record.moveIds]) {
      const move = store.moves.get(id);
      const board = move?.state === "done" && move.boardId ? store.boards.get(move.boardId) : undefined;
      if (board?.moved?.state === "moved") boards.set(board.id, board);
    }
    return [...boards.values()];
  };

  const viewOf = (record: MigrationRecord): MigrationView => ({
    id: record.id,
    cortexUrl: record.cortexUrl,
    stage: record.stage,
    boardNames: record.boardNames,
    boards: record.moveIds.flatMap((id) => {
      try {
        return [computer.get(id)];
      } catch {
        return [];
      }
    }),
    machines: record.machines,
    error: record.error,
    oldRemoved: record.oldRemoved,
    oldBoards: oldBoardsOf(record).map((b) => b.name),
    startedAt: record.createdAt,
    updatedAt: record.updatedAt,
  });

  /** The boards that run here, in the order they move: the first board first, as the list has them. */
  const openBoards = () => host.list().filter((board) => board.state === "open");

  function boardPreview(id: string, origins: ReadonlyMap<string, string>): MigrationBoard {
    const ctx = host.moving.contextOf(id);
    const record = store.boards.get(id);
    if (!ctx || !record) throw new AppError("CONFLICT", `The board ${id} can't be read, so it can't be migrated`);
    const dump = ctx.services.backup.dump();
    const general = ctx.db.prepare("SELECT value_json FROM settings WHERE key = ?").get(GENERAL_PROJECT_KEY) as
      | { value_json: string }
      | undefined;
    const generalId = general ? (JSON.parse(general.value_json) as unknown) : null;
    const projects = ctx.services.projects.list({ includeArchived: true });
    const tasks = new Map<string, number>();
    for (const { task } of dump.tasks) {
      if (task.deleted_at != null) continue;
      tasks.set(String(task.project_id), (tasks.get(String(task.project_id)) ?? 0) + 1);
    }
    const like = projects.map((p) => ({
      id: p.id,
      title: p.title,
      repository: p.repository ?? origins.get(p.id) ?? null,
      archived: p.archivedAt !== null,
      tasks: tasks.get(p.id) ?? 0,
      createdAt: p.createdAt,
    }));
    const into = combinedProjects(like);
    const fates: MigrationProject[] = like.map((p) => {
      const folder = projects.find((q) => q.id === p.id)?.workspaceRoot ?? null;
      const target = into.get(p.id);
      const fate: MigrationProject["fate"] = target
        ? "combined"
        : p.repository
          ? "repository"
          : folder && p.id !== generalId
            ? "folder"
            : "as-is";
      return {
        id: p.id,
        title: p.title,
        archived: p.archived,
        fate,
        repository: p.repository,
        folder,
        into: target ? { id: target.id, title: target.title } : null,
        tasks: p.tasks,
      };
    });
    const count = (table: string): number => {
      try {
        return (ctx.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      } catch {
        return 0;
      }
    };
    const images = boardImages(dump, host.moving.attachmentsDirOf(id));
    return {
      board: { id: record.id, name: record.name, color: record.color },
      counts: {
        tasks: dump.tasks.filter((b) => b.task.deleted_at == null).length,
        projects: dump.projects.length,
        images: images.images.length,
        machineNumbered: dump.tasks.filter((b) => typeof b.task.number_prefix === "string" && b.task.number_prefix)
          .length,
        sailRuns: count("sail_runs"),
        notifications: count("notifications"),
      },
      missingImages: images.missing,
      projects: fates,
      held: held(ctx),
      refusals: moveRefusals(ctx, "to-cortex", { kind: "migration" }),
    };
  }

  async function originsOfBoard(id: string): Promise<Map<string, string>> {
    const ctx = host.moving.contextOf(id);
    if (!ctx) return new Map();
    return computer.originsOf(
      ctx.services.projects
        .list({ includeArchived: true })
        .map((p) => ({ id: p.id, repository: p.repository ?? null, folder: p.workspaceRoot ?? null })),
    );
  }

  /**
   * The machines this server has, and how the migration can reach each: over the connection it opened, which stays
   * while the boards are archived for the migration, or a route of a board's of its own.
   */
  function machinesHere(): Array<MigrationMachine & { record: ReturnType<typeof machinesOf>[number] }> {
    const own = deps.ownRunner();
    const routed = new Set(
      host
        .contexts()[0]
        ?.integrations.fleet.list()
        .machines.filter((m) => m.connection === "connected")
        .map((m) => m.id) ?? [],
    );
    return machinesOf(host).map((machine) => ({
      id: machine.id,
      name: machine.name,
      reach:
        machine.instanceId === own
          ? "own"
          : isConnected(host, machine) || routed.has(machine.id)
            ? "connected"
            : "unreachable",
      record: machine,
    }));
  }

  /**
   * Where other machines reach Cortex: the address it gives for them, else the one the owner typed. Neither is any use
   * to another machine when it is this computer's own (a Cortex that listens here only).
   */
  const machineAddress = (cortexUrl: string, machineUrl: string | null | undefined): string | null =>
    [machineUrl, cortexUrl].find((url): url is string => !!url && !isOwnComputer(url)) ?? null;

  const connectCommand = (cortexUrl: string) => `${SERVER_LAUNCHER_NAME} connect ${cortexUrl} <code>`;

  /** A call to Cortex with the key of one of the migration's moves. */
  async function callCortex(move: MoveRecord, path: string, init: RequestInit = {}): Promise<Response> {
    const data = move.data as { cortexUrl: string; key?: string; cortexMoveId?: string };
    if (!data.key || !data.cortexMoveId) throw new AppError("CONFLICT", "The move's key is gone");
    const res = await deps.fetch(`${data.cortexUrl}${MOVES_PATH}/${data.cortexMoveId}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${data.key}`, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      redirect: "manual",
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new AppError("CONFLICT", body?.error?.message ?? `Cortex answered ${res.status}`);
    }
    return res;
  }

  /** The moves' keys, kept past the boards' moves for the machines' join codes, go once the owner is done with them. */
  function forgetKeys(record: MigrationRecord): void {
    for (const id of record.moveIds) {
      const move = store.moves.get(id);
      if (!move || !("key" in move.data)) continue;
      const { key: _key, ...data } = move.data;
      store.moves.put({ ...move, data });
    }
  }

  /**
   * Every board is on Cortex: each machine this server had is given a join code and told to join it. One that joined
   * already, in this migration or an earlier one, is left as it is.
   */
  async function pointMachines(): Promise<void> {
    const record = read();
    if (!record) return;
    const committed = record.moveIds.map((id) => store.moves.get(id)).find((m) => m?.state === "done");
    const said = committed?.data as { machineUrl?: string | null; machineListens?: boolean } | undefined;
    const sharedAddress = machineAddress(record.cortexUrl, said?.machineUrl);
    const before = new Map(record.machines.map((m) => [m.id, m]));
    const results: MigratedMachine[] = [];
    const firstBoard = record.boardIds[0] ? host.moving.contextOf(record.boardIds[0]) : null;
    const ours = new Set(deps.runners());
    for (const machine of machinesHere()) {
      // A runner of this computer reaches Cortex as this computer does, at the address the owner typed.
      const address = ours.has(machine.record.instanceId) ? record.cortexUrl : sharedAddress;
      const was = before.get(machine.id);
      if (was && (was.state === "joined" || was.state === "already" || was.state === "own")) {
        results.push(was);
        continue;
      }
      const base = { id: machine.id, name: machine.name, why: null, command: null };
      if (machine.reach === "own") {
        results.push({ ...base, state: "own" });
        continue;
      }
      const byHand = (state: "unreached" | "refused", why: string): MigratedMachine => ({
        ...base,
        state,
        why,
        command: connectCommand(address ?? "<Cortex's address>"),
      });
      if (!address) {
        results.push(
          byHand(
            "unreached",
            said?.machineListens
              ? "Cortex has no address of its own to give machines: connect each one to Cortex's address on your network"
              : `Cortex answers on this computer only, so other machines can't reach it: start it with ${brandEnv("BIND")}=private on a tailnet, then point them again`,
          ),
        );
        continue;
      }
      if (machine.reach === "unreachable" || !committed || !firstBoard) {
        results.push(byHand("unreached", "It isn't connected now"));
        continue;
      }
      let code: NewJoinCode;
      try {
        code = NewJoinCode.parse(await (await callCortex(committed, MOVE_JOIN_CODE_PATH, { method: "POST" })).json());
      } catch (error) {
        results.push(byHand("unreached", `Cortex didn't give a code for it: ${messageOf(error)}`));
        continue;
      }
      try {
        const notice: RequestInit = {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: address, code: code.code } satisfies JoinServerNotice),
        };
        // The boards are archived, so their fleets are stopped: a connected machine is reached over its connection.
        const res = isConnected(host, machine.record)
          ? await requestMachine(host, machine.record, FLEET_JOIN_SERVER_PATH, notice)
          : await firstBoard.integrations.fleet.request(machine.id, FLEET_JOIN_SERVER_PATH, notice);
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          const message = (body as { error?: { message?: string } } | null)?.error?.message;
          results.push(
            byHand(
              "refused",
              res.status === 404
                ? "Its version can't join a Cortex by itself: update it, then connect it"
                : (message ?? `It answered ${res.status}`),
            ),
          );
          continue;
        }
        const joined = JoinServerResult.safeParse(body);
        results.push({ ...base, state: joined.success && joined.data.already ? "already" : "joined" });
      } catch (error) {
        results.push(byHand("unreached", messageOf(error)));
      }
    }
    save({ machines: results });
    logInfo(
      log,
      "moves",
      `the migration pointed ${results.filter((m) => m.state === "joined").length} machine(s) at ${sharedAddress ?? record.cortexUrl}`,
    );
    const instanceOf = new Map(machinesOf(host).map((m) => [m.id, m.instanceId]));
    const oursOnCortex = results.some(
      (m) => (m.state === "joined" || m.state === "already") && ours.has(instanceOf.get(m.id) ?? ""),
    );
    // Still `machines` while Cortex sets the folders: the screen and the terminal follow it until they are set, and it
    // can't be dismissed, which would forget the keys the calls use.
    if (oursOnCortex) await placeFolders(record);
    save({ stage: "done" });
  }

  /**
   * This computer's runner is on Cortex now: Cortex sets the folders it couldn't when each board arrived, as checkouts
   * or as projects' folders on it, and the owner sees what is left to choose there.
   */
  async function placeFolders(record: MigrationRecord): Promise<void> {
    for (const id of record.moveIds) {
      const move = store.moves.get(id);
      const data = move?.data as { checkouts?: string[] } | undefined;
      if (!move || move.state !== "done" || !data?.checkouts?.length) continue;
      try {
        const status = CortexMoveStatus.parse(
          await (await callCortex(move, MOVE_CHECKOUTS_PATH, { method: "POST" })).json(),
        );
        const latest = store.moves.get(id)!;
        store.write(() => store.moves.put({ ...latest, data: { ...latest.data, checkouts: status.checkouts } }));
      } catch (error) {
        logInfo(log, "moves", `Cortex didn't set the folders of a migrated board: ${messageOf(error)}`);
      }
    }
  }

  /** Where the migration stands once one of its boards' moves ended. */
  function advance(move: MoveRecord): void {
    const record = read();
    if (!record || !record.moveIds.includes(move.id) || isMigrationOver(record.stage)) return;
    void inTurn(async () => {
      const latest = read()!;
      const moves = latest.moveIds.map((id) => store.moves.get(id));
      const failed = moves.find((m) => m && (m.state === "failed" || m.state === "cancelled"));
      if (failed) {
        // The boards after it don't move: each is cancelled with Cortex, which forgets the move it made for it.
        for (const m of moves) if (m && !isMoveOver(m.state as MoveStage)) await computer.cancel(m.id).catch(() => {});
        if (moves.some((m) => m && !isMoveOver(m.state as MoveStage))) return;
        const view = computer.get(failed.id);
        const moved = moves.filter((m) => m?.state === "done").length;
        save({
          stage: failed.state === "cancelled" && !view.error ? "cancelled" : "failed",
          error:
            failed.state === "cancelled" && !view.error
              ? null
              : `${view.boardName ?? "A board"} didn't move: ${
                  view.refusals.length > 0
                    ? refusalText(view.refusals)
                    : `${(view.error ?? "it was cancelled").replace(/\.$/, "")}.`
                }${moved > 0 ? ` ${moved} board(s) before it are on Cortex already.` : ""}`,
        });
        return;
      }
      const next = moves.find((m) => m && !isMoveOver(m.state as MoveStage));
      if (next) {
        computer.driveMove(next.id);
        return;
      }
      save({ stage: "machines" });
      await pointMachines();
    });
  }
  computer.onOver = advance;

  const service: Migration = {
    async preview() {
      const boards = openBoards();
      const previews: MigrationBoard[] = [];
      for (const board of boards) previews.push(boardPreview(board.id, await originsOfBoard(board.id)));
      const last = read();
      const lastMove = store.moves.all("computer")[0];
      return {
        boards: previews,
        // Boards a move already put on Cortex aren't left behind: restoring one would copy it there again.
        archived: host
          .list()
          .filter((b) => b.state !== "open" && b.moved?.state !== "moved")
          .map((b) => b.name),
        machines: machinesHere().map(({ record: _record, ...machine }) => machine),
        cortexUrl: last?.cortexUrl ?? (lastMove ? (lastMove.data as { cortexUrl?: string }).cortexUrl : null) ?? null,
        dataDir: host.config.homeDir,
      };
    },

    start: (input) =>
      inTurn(async () => {
        if (host.config.role === "cortex") throw new AppError("CONFLICT", "A Cortex doesn't migrate into another");
        const parsed = parseCortexAddress(input.cortexUrl);
        if ("error" in parsed) throw new AppError("VALIDATION", parsed.error);
        const record = read();
        if (record && !isMigrationOver(record.stage) && record.stage !== "allowing") {
          throw new AppError("CONFLICT", "The migration is under way already");
        }
        const going = store.moves
          .all("computer")
          .find((m) => !isMoveOver(m.state as MoveStage) && m.state !== "allowing");
        if (going) throw new AppError("CONFLICT", "A board is being moved. Wait for that move to end.");
        const boards = openBoards();
        if (boards.length === 0) throw new AppError("CONFLICT", "No board runs here, so there is nothing to migrate");
        if (boards.length > MIGRATION_MAX_BOARDS) {
          throw new AppError("CONFLICT", `A migration moves up to ${MIGRATION_MAX_BOARDS} boards: archive the rest`);
        }
        // Running work stops a migration as it stops a move; held tasks it takes back, shared repositories it combines.
        const refusals = boards.flatMap((board) => {
          const ctx = host.moving.contextOf(board.id);
          return ctx
            ? moveRefusals(ctx, "to-cortex", { kind: "migration" })
                .filter((r) => r.kind !== "held")
                .map((r) => ({ ...r, message: `${board.name}: ${r.message}` }))
            : [];
        });
        if (refusals.length > 0) throw new AppError("CONFLICT", refusalText(refusals), { refusals });
        await computer.checkCortex(parsed.url, "to-cortex");
        // Another migration, for boards turned back on since: the last one's old boards stay its to remove.
        if (record) forgetKeys(record);
        const earlierMoveIds =
          record && !record.oldRemoved ? [...(record.earlierMoveIds ?? []), ...record.moveIds] : [];
        const secret = randomBytes(32).toString("base64url");
        const state = randomBytes(32).toString("base64url");
        const at = now().toISOString();
        const next: MigrationRecord = {
          id: newId(),
          cortexUrl: parsed.url,
          stage: "allowing",
          boardIds: boards.map((b) => b.id),
          boardNames: boards.map((b) => b.name),
          secret,
          state,
          moveIds: [],
          earlierMoveIds,
          // Machines that joined this Cortex in the last one are on it already, and aren't tried again.
          machines:
            record?.cortexUrl === parsed.url
              ? record.machines.filter((m) => m.state === "joined" || m.state === "already")
              : [],
          error: null,
          oldRemoved: false,
          createdAt: at,
          updatedAt: at,
        };
        store.write(() => store.settings.set(MIGRATION_KEY, next));
        const query = new URLSearchParams({
          challenge: challengeOf(secret),
          port: String(deps.port()),
          state,
          computer: hostname().slice(0, 60) || "this computer",
          direction: "to-cortex",
          board: next.boardNames.join("\n").slice(0, 1300),
          deleteOld: "0",
          kind: "migration",
          boards: String(boards.length),
        });
        return { migration: viewOf(next), allowUrl: `${parsed.url}${MOVE_ALLOW_PATH}?${query.toString()}` };
      }),

    async allowed({ state, code, error }) {
      const record = read();
      if (!record || record.stage !== "allowing" || !state || record.state !== state) return null;
      if (error || !code) return viewOf(save({ stage: "cancelled", secret: undefined, state: undefined }));
      if (Date.parse(record.createdAt) + ALLOW_MS <= now().getTime()) {
        return viewOf(
          save({
            stage: "failed",
            error: "The yes came after the ten minutes the migration waits for. Start it again.",
            secret: undefined,
            state: undefined,
          }),
        );
      }
      const res = await deps
        .fetch(`${record.cortexUrl}${MOVE_KEY_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, secret: record.secret }),
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        })
        .catch((cause: unknown) => {
          throw new AppError("CONFLICT", `Couldn't reach ${record.cortexUrl}: ${messageOf(cause)}`);
        });
      const key = MoveKey.safeParse(res.ok ? await res.json() : null);
      const latest = read();
      if (!latest || latest.stage !== "allowing" || latest.state !== state) return latest ? viewOf(latest) : null;
      const keys = key.success ? [{ moveId: key.data.moveId, key: key.data.key }, ...key.data.more] : [];
      if (keys.length !== latest.boardIds.length) {
        return viewOf(
          save({
            stage: "failed",
            error: "Cortex didn't take the answer, or doesn't migrate boards yet. Update it, then start again.",
            secret: undefined,
            state: undefined,
          }),
        );
      }
      // A move for each board, as the computer's moves keep them, waiting to be driven one after the other.
      const at = now().toISOString();
      const moveIds = latest.boardIds.map((boardId, index) => {
        const id = newId();
        const move: MoveRecord = {
          id,
          side: "computer",
          direction: "to-cortex",
          state: "checking",
          boardId,
          newBoardId: null,
          keyHash: null,
          data: {
            cortexUrl: latest.cortexUrl,
            boardName: latest.boardNames[index] ?? null,
            deleteOld: false,
            key: keys[index]!.key,
            cortexMoveId: keys[index]!.moveId,
            progress: null,
            error: null,
            refusals: [],
            kind: "migration",
            migration: latest.id,
          },
          createdAt: at,
          updatedAt: at,
        };
        store.write(() => store.moves.put(move));
        return id;
      });
      const moving = save({ stage: "moving", moveIds, secret: undefined, state: undefined });
      logInfo(log, "moves", `migrating ${moveIds.length} board(s) to ${latest.cortexUrl}`);
      computer.driveMove(moveIds[0]!);
      return viewOf(moving);
    },

    current() {
      const record = read();
      if (!record || record.dismissed) return null;
      // A question never answered is over after the ten minutes.
      if (record.stage === "allowing" && Date.parse(record.createdAt) + ALLOW_MS <= now().getTime()) {
        return viewOf(save({ stage: "cancelled", secret: undefined, state: undefined }));
      }
      return viewOf(record);
    },

    retry() {
      const record = read();
      const waiting = record?.moveIds.map((id) => store.moves.get(id)).find((m) => m?.state === "waiting");
      if (!record || !waiting) throw new AppError("CONFLICT", "No board of the migration waits for Cortex");
      computer.retry(waiting.id);
      return viewOf(read()!);
    },

    async cancel() {
      const record = read();
      if (!record || isMigrationOver(record.stage)) throw new AppError("CONFLICT", "No migration is under way");
      if (record.stage === "allowing") return viewOf(save({ stage: "cancelled", secret: undefined, state: undefined }));
      if (record.stage === "machines") throw new AppError("CONFLICT", "Every board is on Cortex already");
      // The board under way stops; `advance` then cancels the rest and ends the migration.
      const moves = record.moveIds.map((id) => store.moves.get(id)).filter((m): m is MoveRecord => m !== null);
      const going = moves.find((m) => !isMoveOver(m.state as MoveStage));
      if (going) await computer.cancel(going.id);
      return viewOf(read()!);
    },

    machinesAgain: () =>
      inTurn(async () => {
        const record = read();
        if (!record || record.stage !== "done") throw new AppError("CONFLICT", "The boards haven't all moved yet");
        save({ stage: "machines" });
        await pointMachines();
        return viewOf(read()!);
      }),

    removeOld: () =>
      inTurn(async () => {
        const record = read();
        if (!record || !isMigrationOver(record.stage)) {
          throw new AppError("CONFLICT", "The migration hasn't ended yet");
        }
        // Boards that moved before a failure, or in an earlier migration, are on Cortex all the same.
        const moved = oldBoardsOf(record);
        if (moved.length === 0) throw new AppError("CONFLICT", "No board moved, so there are no old copies to remove");
        for (const board of moved) {
          if (store.boards.get(board.id)) await host.moving.removeLeft(board.id);
        }
        logInfo(log, "moves", `removed the old copies of ${moved.length} migrated board(s)`);
        forgetKeys(record);
        return viewOf(save({ oldRemoved: true }));
      }),

    dismiss() {
      const record = read();
      if (!record) return;
      if (!isMigrationOver(record.stage)) throw new AppError("CONFLICT", "The migration hasn't ended yet");
      forgetKeys(record);
      save({ dismissed: true });
    },

    keepsMachines() {
      const record = read();
      return (
        record !== null &&
        !record.dismissed &&
        !record.oldRemoved &&
        (record.stage === "moving" || record.stage === "machines" || record.stage === "done")
      );
    },

    resume() {
      const record = read();
      if (!record) return;
      if (record.stage === "machines") void inTurn(() => pointMachines());
      // A restart between two boards: the one after the last that ended starts.
      if (record.stage === "moving") {
        const moves = record.moveIds.map((id) => store.moves.get(id));
        const last = [...moves].reverse().find((m) => m && isMoveOver(m.state as MoveStage));
        const going = moves.some((m) => m && !isMoveOver(m.state as MoveStage) && m.state !== "checking");
        if (last && !going) advance(last);
        else if (!last && moves[0]?.state === "checking") computer.driveMove(moves[0].id);
      }
    },

    async idle() {
      // Settled once a round changes nothing: no move driven, no turn of the migration's queued.
      const snapshot = () => {
        const record = read();
        const moves = record?.moveIds.map((id) => store.moves.get(id)?.updatedAt ?? "") ?? [];
        return JSON.stringify([record?.updatedAt, moves]);
      };
      let last = "";
      for (let round = 0; round < 1000; round += 1) {
        await computer.idle();
        await working;
        await new Promise((resolve) => setTimeout(resolve, 10));
        const seen = snapshot();
        if (seen === last) return;
        last = seen;
      }
    },
  };
  return service;
}
