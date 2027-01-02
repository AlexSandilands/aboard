import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  BOARD_ID_PATTERN,
  BoardsReply,
  ChooseBoardReply,
  FoundTaskReply,
  boardBasePath,
  splitBoardPath,
  type ChooseBoardParams,
} from "@repo/contracts";
import type { AppContext } from "../../app.ts";
import { COPIED_SETTINGS, MACHINES_SETTINGS, copySettings } from "../../boards/copySettings.ts";
import { markRunnerFolder } from "../../boards/legacyFolder.ts";
import { BOARD_DB_FILE, BOARDS_FOLDER } from "../../boards/onDisk.ts";
import { startWork } from "../../boards/runtime.ts";
import { configWith, type Config } from "../../config.ts";
import { createContext } from "../../context.ts";
import type { Db } from "../../db/database.ts";
import { Hono } from "hono";
import { getPath } from "hono/utils/url";
import { asConnected, guard } from "../../http/guard.ts";
import { defaultRunGit } from "../../integrations/backup/backup.ts";
import type { IntegrationOverrides } from "../../integrations/deps.ts";
import { createSharedGitLogins } from "../../integrations/index.ts";
import { createMachineReads } from "../../integrations/machineReads.ts";
import { track } from "../../integrations/loopMonitor.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import { withLogPrefix } from "../../logging.ts";
import type { MachinePairing } from "./outward.ts";
import { ASK_WITHIN_MS, CortexUnreachableError, beforeTheCall, unanswered, type CortexLink } from "./cortexLink.ts";
import { asAgentCall, askHeld, callSignal, untilReady } from "./heldAsk.ts";
import { severalBoards } from "./agentBoards.ts";
import { namedFolder, withHomeFolders } from "./namedFolder.ts";
import { FolderSilentError, openProjectFolder } from "./projectFolders.ts";
import { createSessionSharingFile } from "./sessionSharing.ts";
import type { InFlight, RunnerScope } from "./types.ts";
import { matchedStores, routeAmongStores, type RoutedStore, type StoreRoute } from "./route.ts";
import {
  callNames,
  describesTools,
  fromBrowser,
  placeOf,
  toolCallOf,
  type CallNames,
  type ToolCall,
} from "../../http/toolCall.ts";
import { createRepoGate } from "../../sail/repoGate.ts";
import { removeWorktree, repositoryOfWorktree, uncommittedWork, worktreesUnder } from "../../sail/worktrees.ts";

// A runner's stores (ADR 0038): one per board of the server it works for. The first is the store it always had, in its data
// dir, for the board it knows the server by; every other board's is in `boards/<board id>/`, and its calls come in under
// `/b/<board id>`. Only this module opens, starts and stops them.

export type StoreContext = AppContext & { db: Db };
export type StoreFetch = (request: Request, env?: unknown) => Response | Promise<Response>;

interface Store {
  boardId: string | null;
  ctx: StoreContext;
  fetch: StoreFetch;
  stop: (() => void) | null;
}

export interface RunnerStoresDeps {
  config: Config;
  overrides?: IntegrationOverrides | undefined;
  /** Builds a store's app. */
  app(ctx: StoreContext): StoreFetch;
  /** What the first store needs before its app is built: the connection it opens, which its routes serve. */
  prepare?(first: StoreContext, stores: RunnerStores): void;
  log?: Logger;
}

export interface RunnerStores {
  /** The store the runner always had. */
  first: StoreContext;
  /** Every store that is open, the first one first. */
  contexts(): StoreContext[];
  /** The ids of the boards with a store of their own here, open or not. */
  boardIds(): string[];
  /** Why a board's store couldn't be opened; null when it is open, or there is none. */
  failure(boardId: string): string | null;
  /**
   * The front door. A path under `/b/<board id>` is that board's store's; its machine API, which the server calls with the
   * runner's one credential, opens the store the first time. An agent's call elsewhere is given to the store of the board
   * it is for, opened the same way when Cortex says it is that board's. Anything else is the first store's. `pairing` is the
   * server a request arrived from over the connection the runner opened.
   */
  fetch(request: Request, env?: unknown, pairing?: MachinePairing): Promise<Response>;
  /** Work going on in every store. */
  workInFlight(): number;
  start(): void;
  close(): void;
}

const MACHINE_KEYS: ReadonlySet<string> = new Set(MACHINES_SETTINGS);

/**
 * Keeps what is set on the machine the same in every store: its name, and how it reaches its T3 Code and terminals. The
 * first store is where it is set (Settings, `/fleet/t3/connect`).
 */
function followMachineSettings(first: StoreContext, others: () => StoreContext[]): void {
  const { settings } = first.services;
  const copy = () => {
    for (const ctx of others()) {
      try {
        copySettings(first.db, ctx.db, MACHINE_KEYS);
      } catch {
        // One that is closing gets them at its next start.
      }
    }
  };
  const update = settings.update.bind(settings);
  settings.update = (input) => {
    const result = update(input);
    copy();
    return result;
  };
  const setT3Access = settings.setT3Access.bind(settings);
  settings.setT3Access = (access) => {
    setT3Access(access);
    copy();
  };
}

/** How long an agent that connects waits to hear which boards there are, before it is told what was last known. */
const BOARDS_WITHIN_MS = 5_000;

const isFleetPath = (path: string): boolean => path.startsWith("/fleet/") || path.startsWith("/machine/");

const notFound = (message: string): Response =>
  Response.json({ error: { code: "NOT_FOUND", message } }, { status: 404 });

/** The board a call names, by name or id; null for none. */
const boardNamedBy = (call: ToolCall): string | null =>
  (typeof call.args.board === "string" && call.args.board.trim()) || null;

/** The refusal of a call that names a board to a server from before that, which would go by the rest of the call. */
const cantTakeBoard = (server: string): string =>
  `CONFLICT: ${server} runs a version that can't take board from an agent on a machine, so nothing was done. ` +
  "Ask the user to update it, or leave board out and name the project by its projectId or the task by its id.";

/** The refusal of tool calls sent together: the server they reach would guess the board of each. */
const refusedBatch = (): Response =>
  Response.json({
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Send one tool call at a time: each may be for another board." },
  });

const BEING_REMOVED = "This machine's store of that board is being removed: the board was deleted";
const beingRemoved = (): Response =>
  Response.json({ error: { code: "CONFLICT", message: BEING_REMOVED } }, { status: 409 });

/**
 * A request's path as a store's app reads it, decoded: what is decided here by the path is then about the route that
 * answers, however the path was written.
 */
const pathOf = (request: Request) => splitBoardPath(getPath(request));

const addressWith = (request: Request, path: string): string => {
  const url = new URL(request.url);
  url.pathname = path;
  return url.href;
};

/** The request with the store's part of the address taken off, as the store's app knows its paths. */
function withPath(request: Request, path: string): Request {
  return new Request(addressWith(request, path), request);
}

/** How a store of a Cortex finds a task, which it keeps no copy of: by asking Cortex (ADR 0042). */
const findTaskOn = (cortex: CortexLink | null): Pick<RoutedStore, "findTask"> =>
  cortex
    ? { findTask: async (ref) => FoundTaskReply.parse(await askHeld(cortex, "findTask", { ref }, { repeat: true })) }
    : {};

export function createRunnerStores(deps: RunnerStoresDeps): RunnerStores {
  const { config } = deps;
  // One machine, one lock on each plain folder and one fetch gate per repository: every board's store here shares them.
  const overrides: IntegrationOverrides = {
    plainFolders: new Set<string>(),
    repoGate: createRepoGate(),
    ...deps.overrides,
  };
  // One computer: its T3 Code, sessions, transcripts, CLIs and skills are read once for every board's store.
  const reads = createMachineReads(config, overrides);
  const gitLogins = createSharedGitLogins(config, overrides);
  const log = deps.log ?? overrides?.log ?? console;
  const inMemory = config.dbPath === ":memory:";
  const stores = new Map<string, Store>();
  const failures = new Map<string, string>();
  let started = false;
  let closed = false;

  const all = (): Store[] => [firstStore, ...stores.values()];
  // In the runner's data dir, which every store's config shares; a board's store has only its own files in its folder.
  const sessionSharing = createSessionSharingFile(config.homeDir, log);
  const workInFlight = () => all().reduce((sum, store) => sum + store.ctx.integrations.runnerHost.workInFlight(), 0);
  const inFlight = (): InFlight =>
    all().reduce(
      (sum, store) => {
        const { work, agents } = store.ctx.integrations.runnerHost.inFlight();
        return { work: sum.work + work, agents: sum.agents + agents };
      },
      { work: 0, agents: 0 },
    );
  const scopeOf = (boardId: string | null): RunnerScope => ({
    boardId,
    workInFlight,
    inFlight,
    machine:
      boardId === null
        ? null
        : {
            updater: firstStore.ctx.integrations.runnerHost.updater,
            logins: firstStore.ctx.integrations.runnerHost.logins,
          },
    reads,
    gitLogins,
    stores: () =>
      all().map((store) => ({
        boardId: store.boardId,
        services: store.ctx.services,
        seen: store.ctx.integrations.runnerHost.seenAgents,
      })),
    dropStore: (deleted) => drop(deleted),
    runGit: overrides.runGit,
    folderGate: overrides.runnerHost?.folderGate,
    sessionSharing,
    cortex: () => {
      const outward = first.outward;
      const cortex = outward?.cortex();
      if (!outward || !cortex) return null;
      return {
        url: cortex.url,
        board: cortex.board,
        downSince: () => outward.cortex()?.downSince ?? null,
        ask: (method, params, timeoutMs = ASK_WITHIN_MS) =>
          outward.ask(boardId, method, params, timeoutMs, outward.choosesBoard() !== false),
        fetch: (path, init) => outward.fetch(path, init),
        ready: (startedAt, signal) => outward.ready(startedAt, signal),
        connection: () => outward.connection(),
        choosesBoard: () => outward.choosesBoard(),
        epoch: () => outward.epoch(),
      };
    },
  });

  const first = createContext(config, overrides, undefined, scopeOf(null));
  // The folder is a runner's from now on, joined or not: nothing takes it for an old board's (`folderKind`).
  if (!inMemory) markRunnerFolder(config.homeDir);
  followMachineSettings(first, () => [...stores.values()].map((store) => store.ctx));
  const firstStore: Store = { boardId: null, ctx: first, fetch: () => notFound("Not ready"), stop: null };

  /** A board's folder here. Anything but a board id is refused: what is in it may be removed. */
  const folderOf = (boardId: string) => {
    if (!BOARD_ID_PATTERN.test(boardId)) throw new Error(`"${boardId}" isn't a board id`);
    return join(config.homeDir, BOARDS_FOLDER, boardId);
  };

  const startStore = (store: Store): void => {
    if (!started || store.stop) return;
    const begin = () => startWork(store.ctx, { pollers: config.pollers });
    store.stop = store.boardId === null ? begin() : withLogPrefix(`[${store.boardId}]`, begin);
  };

  /** The store of `boardId`, opened now if it isn't yet; made when `make`, else null for one that isn't there. */
  const open = (boardId: string, make: boolean): Store | null => {
    if (closed || dropping.has(boardId)) return null;
    return stores.get(boardId) ?? track("opening a board's store", () => openNow(boardId, make));
  };

  const openNow = (boardId: string, make: boolean): Store | null => {
    const folder = folderOf(boardId);
    const dbPath = inMemory ? ":memory:" : join(folder, BOARD_DB_FILE);
    const made = inMemory || !existsSync(dbPath);
    if (made && !make) return null;
    let ctx: StoreContext | null = null;
    try {
      if (!inMemory) mkdirSync(folder, { recursive: true });
      ctx = createContext(
        {
          ...configWith(config, {
            dbPath,
            worktreesDir: join(folder, "worktrees"),
            attachmentsDir: join(folder, "attachments"),
            basePath: boardBasePath(boardId),
            // Its runs are given the store's own address, so their agents' calls come back to it and no other.
            pagePath: () => boardBasePath(boardId),
          }),
          // One machine: what identifies it is the first store's.
          instanceId: first.instanceId,
        },
        overrides,
        undefined,
        scopeOf(boardId),
      );
      // What was set on the machine, at first the board's settings too until the board sends its own.
      copySettings(first.db, ctx.db, made ? new Set([...COPIED_SETTINGS, ...MACHINES_SETTINGS]) : MACHINE_KEYS);
      const store: Store = { boardId, ctx, fetch: deps.app(ctx), stop: null };
      stores.set(boardId, store);
      failures.delete(boardId);
      startStore(store);
      return store;
    } catch (cause) {
      ctx?.db.close();
      const why = messageOf(cause);
      failures.set(boardId, why);
      log.warn(`[runner] couldn't open the store of the board ${boardId}: ${why}`);
      return null;
    }
  };

  /**
   * Closes and removes a deleted board's store, once nothing of the board is in it: no work going on, and no worktree
   * with changes that aren't committed, which are nowhere else (ADR 0038). Clean worktrees go by git first, so their
   * repositories don't list folders that are gone; their branches stay.
   */
  /** Boards whose store is being removed: none is opened again, nor given a call, meanwhile. */
  const dropping = new Set<string>();
  /** The calls each board's store is answering: one let in before its removal began is waited for. */
  const answering = new Map<string, number>();

  /** A call given to a board's store, counted while it is answered. */
  async function answerBy(store: Store, request: Request, env: unknown): Promise<Response> {
    const id = store.boardId;
    if (id === null) return store.fetch(request, env);
    if (dropping.has(id)) return beingRemoved();
    answering.set(id, (answering.get(id) ?? 0) + 1);
    try {
      return await store.fetch(request, env);
    } finally {
      const left = (answering.get(id) ?? 1) - 1;
      if (left > 0) answering.set(id, left);
      else answering.delete(id);
    }
  }

  async function drop(boardId: string): Promise<string | null> {
    if (!BOARD_ID_PATTERN.test(boardId)) return `"${boardId}" isn't a board id, so nothing was removed`;
    if (dropping.has(boardId)) return "That board's store is being removed already";
    dropping.add(boardId);
    try {
      return await track("removing a board's store", () => dropNow(boardId));
    } finally {
      dropping.delete(boardId);
    }
  }

  async function dropNow(boardId: string): Promise<string | null> {
    const busy = () =>
      (stores.get(boardId)?.ctx.integrations.runnerHost.workInFlight() ?? 0) > 0 || (answering.get(boardId) ?? 0) > 0
        ? "Work for that board is still going on here"
        : null;
    if (busy()) return busy();
    const runGit = overrides?.runGit ?? defaultRunGit;
    const worktreesDir = join(folderOf(boardId), "worktrees");
    const worktrees = inMemory ? [] : worktreesUnder(worktreesDir);
    const unsavedLine = (unsaved: readonly string[]) =>
      `${unsaved.length === 1 ? "A worktree of that board here has" : `${unsaved.length} worktrees of that board here have`} ` +
      `changes that aren't committed, or can't be read: ${unsaved.join(", ")}. Commit them or remove the folder first`;
    const unsaved = await uncommittedWork(runGit, worktrees);
    if (unsaved.length > 0) return unsavedLine(unsaved);
    // A run may have started while git was asked.
    if (busy()) return busy();
    // Each removed by git, which looks again: one changed since the look above stays, and so does the store.
    const kept: string[] = [];
    for (const path of worktrees) {
      try {
        const repository = repositoryOfWorktree(path);
        if (repository) await openProjectFolder(repository, { gate: overrides?.runnerHost?.folderGate });
        if ((await removeWorktree(runGit, path, { branchPrefixes: [] })) === "dirty") kept.push(path);
      } catch (error) {
        log.warn(`[runner] couldn't remove the worktree ${path}: ${messageOf(error)}`);
        kept.push(path);
      }
    }
    if (!inMemory) kept.push(...worktreesUnder(worktreesDir).filter((path) => !kept.includes(path)));
    if (kept.length > 0) return unsavedLine(kept);
    // A run started, or a call let in before, while git removed them: the store stays until it is done.
    if (busy()) return busy();
    const store = stores.get(boardId);
    if (store) {
      store.stop?.();
      store.stop = null;
      stores.delete(boardId);
      store.ctx.db.close();
    }
    failures.delete(boardId);
    if (inMemory) return null;
    try {
      rmSync(folderOf(boardId), { recursive: true, force: true });
      logInfo(log, "runner", `removed the store of the deleted board ${boardId}`);
    } catch (error) {
      log.warn(`[runner] couldn't remove the store of the deleted board ${boardId}: ${messageOf(error)}`);
    }
    return null;
  }

  // Those there are already; one that can't be opened says why when its board calls, and the others go on.
  if (!inMemory) {
    const folder = join(config.homeDir, BOARDS_FOLDER);
    const found = existsSync(folder)
      ? readdirSync(folder).filter(
          (name) => BOARD_ID_PATTERN.test(name) && existsSync(join(folder, name, BOARD_DB_FILE)),
        )
      : [];
    for (const boardId of found) open(boardId, false);
  }

  const routedStores = (): RoutedStore[] =>
    all().map((store) => ({
      boardId: store.boardId,
      services: store.ctx.services,
      ...findTaskOn(store.ctx.runner?.cortex() ?? null),
      config:
        store.boardId === null
          ? config
          : {
              dbPath: inMemory ? ":memory:" : join(folderOf(store.boardId), BOARD_DB_FILE),
              worktreesDir: join(folderOf(store.boardId), "worktrees"),
            },
    }));

  const decoded = (text: string): string | null => {
    try {
      return decodeURIComponent(text);
    } catch {
      return null;
    }
  };

  /** The server's boards as it last said, and which server that was. */
  let lastBoards: { url: string; names: string | null } | null = null;

  /**
   * The server's boards in a line while it has several, asked anew for every agent that connects or lists the tools, so
   * a board made or deleted needs nothing from this machine. While it can't be reached, as it last said. Null for one
   * board, and for a server that doesn't answer it.
   */
  async function boardsOf(cortex: CortexLink): Promise<string | null> {
    try {
      const { names } = BoardsReply.parse(await cortex.ask("boards", {}, BOARDS_WITHIN_MS));
      lastBoards = { url: cortex.url, names };
    } catch (error) {
      if (!(error instanceof CortexUnreachableError)) lastBoards = null;
    }
    return lastBoards?.url === cortex.url ? lastBoards.names : null;
  }

  /**
   * The store of a call, as Cortex says: only it knows which boards run, and what each has, those with no store here
   * among them. Asked with the tasks the call names, its project, its folder as this machine reads it, and which stores
   * have it.
   */
  async function chosenByCortex(
    cortex: CortexLink,
    call: ToolCall,
    names: CallNames,
  ): Promise<StoreRoute & { line?: string | undefined }> {
    const { projectId, workspacePath, repository } = placeOf(withHomeFolders(call.args));
    const machine = first.services.settings.get().machineName;
    const wanted = boardNamedBy(call);
    try {
      const named = workspacePath
        ? await namedFolder(workspacePath, callSignal(), overrides.runGit, overrides.runnerHost?.folderGate)
        : null;
      const folder = named && { path: named.path, origin: named.origin };
      // By the paths as they were named first: a worktree a store made is that board's, whoever else has its main checkout.
      // One no store has is its main checkout's project.
      const asNamed = await matchedStores(names, routedStores(), overrides.runnerHost?.folderLooks);
      const matched =
        asNamed.length === 0 && folder
          ? await matchedStores({ ...names, paths: [folder.path] }, routedStores(), overrides.runnerHost?.folderLooks)
          : asNamed;
      const params: ChooseBoardParams = {
        tool: call.name,
        ...(wanted ? { board: wanted } : {}),
        takesBoard: true,
        tasks: [...names.tasks],
        place: {
          ...(projectId ? { projectId } : {}),
          ...(repository ? { repository } : {}),
          ...(folder ? { folder } : {}),
        },
        matched: matched.map((store) => store.boardId),
      };
      const reply = ChooseBoardReply.parse(await askHeld(cortex, "chooseBoard", params, { repeat: true }));
      if ("refused" in reply) return { to: "refused", message: reply.refused };
      if (wanted && !reply.byBoard) return { to: "refused", message: cantTakeBoard(cortex.board.name) };
      return { to: "store", boardId: reply.store, line: reply.line };
    } catch (error) {
      // Never a guess instead: the call may be for a board the first store isn't.
      const message =
        error instanceof CortexUnreachableError
          ? unanswered(cortex, machine, beforeTheCall(error))
          : error instanceof FolderSilentError
            ? `CONFLICT: ${messageOf(error)}`
            : `CONFLICT: ${cortex.board.name} refused the call from ${machine}: ${messageOf(error)}`;
      return { to: "refused", message };
    }
  }

  /** `text` as the refusal of the tool call `id`. */
  const refusedCall = (id: unknown, text: string): Response =>
    Response.json({ jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text }], isError: true } });

  /** Holds a call until Cortex can be asked; what its agent is told when that didn't come, else null. */
  async function stillAway(cortex: CortexLink): Promise<string | null> {
    try {
      await untilReady(cortex);
      return null;
    } catch (error) {
      if (!(error instanceof CortexUnreachableError)) throw error;
      return unanswered(cortex, first.services.settings.get().machineName, error);
    }
  }

  /**
   * The refusal of a call at one board's own address that names another as `board`, which must not end up here, as
   * Cortex refuses it (`routeCall`), and of calls sent together, which may; null for any other.
   */
  async function refusedAtBoard(boardId: string, request: Request): Promise<Response | null> {
    const call = await toolCallOf(request);
    if (call === "batch") return refusedBatch();
    const wanted = call && boardNamedBy(call);
    const cortex = first.runner?.cortex() ?? null;
    if (!wanted || wanted.toLowerCase() === boardId || !cortex) return null;
    const away = await stillAway(cortex);
    if (away !== null) return refusedCall(call.id, away);
    if (cortex.choosesBoard() === false) return refusedCall(call.id, cantTakeBoard(cortex.board.name));
    const route = await chosenByCortex(cortex, call, callNames(withHomeFolders(call.args)));
    if (route.to !== "store") return refusedCall(call.id, route.message);
    if (route.boardId === boardId) return null;
    return refusedCall(call.id, `CONFLICT: This connection is for one board alone, so it can't reach "${wanted}".`);
  }

  /**
   * The answer to an agent's call at the runner's own address that belongs to another board's store, or null for the
   * first store's: an MCP tool call or a task's REST route, by the task, folder or project it names.
   */
  async function routeAgentCall(request: Request, path: string, env: unknown): Promise<Response | null> {
    if (request.method !== "POST" || path !== "/mcp") {
      const ref = /^\/api\/tasks\/([^/]+)/.exec(path)?.[1];
      if (stores.size === 0 || !ref || fromBrowser(request)) return null;
      const task = decoded(ref);
      // One that can't be read names nothing here: the first store's route answers it, as it would anything else.
      if (task === null) return null;
      const route = await routeAmongStores({ tasks: [task], paths: [], projectIds: [] }, routedStores());
      if (route.to === "ambiguous") {
        return Response.json(
          { error: { code: "CONFLICT", message: route.message.replace(/^CONFLICT: /, "") } },
          { status: 409 },
        );
      }
      return route.boardId ? routedTo(route.boardId, request, env) : null;
    }
    const call = await toolCallOf(request);
    const cortex = first.runner?.cortex() ?? null;
    if (!call) {
      const boards = cortex && (await describesTools(request)) ? await boardsOf(cortex) : null;
      if (boards !== null) severalBoards.set(request, { names: boards });
      return null;
    }
    // Known once it is back, if it is away for a short time.
    const away = cortex && (await stillAway(cortex));
    if (away !== null) return call === "batch" ? refusedBatch() : refusedCall(call.id, away);
    const chooses = cortex !== null && cortex.choosesBoard() !== false;
    // What the stores have says nothing of a board's name, and the call would lose it on the way.
    if (cortex && !chooses) {
      if (call === "batch") return refusedBatch();
      if (boardNamedBy(call)) return refusedCall(call.id, cantTakeBoard(cortex.board.name));
    }
    // With the first store alone, only Cortex can say that a call is another board's.
    if (stores.size === 0 && !chooses) return null;
    // Each call in a batch may be for another board, and the first store's answer would guess, as the board server's would.
    if (call === "batch") return refusedBatch();
    const refused = (text: string): Response => refusedCall(call.id, text);
    const names = callNames(withHomeFolders(call.args));
    const route: StoreRoute & { line?: string | undefined } = chooses
      ? await chosenByCortex(cortex, call, names)
      : await routeAmongStores(names, routedStores(), overrides.runnerHost?.folderLooks);
    if (route.to !== "store") return refused(route.message);
    if (route.line) severalBoards.set(request, { line: route.line });
    if (route.boardId === null) return null;
    if (dropping.has(route.boardId)) return refused(`${BEING_REMOVED}.`);
    // Cortex may name a board that hasn't called this machine yet, whose store is made now as its first call would.
    if (!open(route.boardId, true)) return refused(`CONFLICT: ${notOpened(route.boardId)}`);
    return routedTo(route.boardId, request, env);
  }

  const notOpened = (boardId: string): string =>
    `This machine couldn't open its store of that board: ${failures.get(boardId) ?? "it is closing"}`;

  /** The answer of the store a call was routed to, which may have begun to be removed since it was looked in. */
  async function routedTo(boardId: string, request: Request, env: unknown): Promise<Response | null> {
    if (dropping.has(boardId)) return beingRemoved();
    const store = stores.get(boardId);
    return store ? answerBy(store, request, env) : null;
  }

  // The first store's guard, run before the front door picks a store by what a call names: the refusal of an unclear call
  // names tasks, so nothing that the store's own app would turn away may get one, nor have the stores searched for it.
  const frontGuard = new Hono({ getPath: (request) => pathOf(request).path })
    .use("*", guard({ config }))
    .all("*", () => new Response(null, { status: 204 }));
  /** Null when the guard lets the request in, else its refusal. */
  const refusedAtDoor = async (request: Request, env: unknown): Promise<Response | null> => {
    const answer = await frontGuard.fetch(request, env);
    return answer.status === 204 ? null : answer;
  };

  /** What `fetch` answers, once an agent's call is known as one (`asAgentCall`). */
  async function answered(request: Request, env: unknown, pairing: MachinePairing | undefined): Promise<Response> {
    const { board, path: decodedRest } = pathOf(request);
    if (!board) {
      // An agent on this machine at its one address: the call goes to the store of the board it names.
      if (!pairing && (stores.size > 0 || decodedRest === "/mcp")) {
        const refused = await refusedAtDoor(request, env);
        if (refused) return refused;
        const routed = await routeAgentCall(request, decodedRest, env);
        if (routed) return routed;
      }
      return firstStore.fetch(pairing ? asConnected(request, pairing) : request, env);
    }
    // Passed on as it was written, as decoding may change what a segment says (a Windows path's `%5C`), unless only
    // decoding shows the board.
    const written = splitBoardPath(new URL(request.url).pathname);
    const rest = written.board === board ? written.path : decodedRest;
    // The address alone: the request made with it takes the body, which is read below first.
    const { board: second, path } = pathOf(new Request(addressWith(request, rest)));
    // The store's app would take that one off too, and answer for a board it isn't.
    if (second) return notFound("An address names one board");
    if (isFleetPath(path)) {
      // Only the server this runner works for opens a store, and the guard of the store takes the server's word.
      const caller = pairing;
      if (!caller) return Response.json({ error: { code: "VALIDATION", message: "Unauthorized" } }, { status: 401 });
      if (dropping.has(board)) return beingRemoved();
      const store = open(board, true);
      if (!store) {
        return Response.json(
          {
            error: {
              code: "CONFLICT",
              message: notOpened(board),
            },
          },
          { status: 409 },
        );
      }
      return answerBy(store, asConnected(withPath(request, rest), caller), env);
    }
    // An agent at work for a board, at the address its run was given. Whether this machine has a store of a board is
    // for those its guard lets in.
    const refused = await refusedAtDoor(request, env);
    if (refused) return refused;
    // Before the store is looked up: it may be removed while Cortex is asked, and only a call it has holds that up.
    const elsewhere = request.method === "POST" && path === "/mcp" ? await refusedAtBoard(board, request) : null;
    if (elsewhere) return elsewhere;
    if (dropping.has(board)) return beingRemoved();
    const store = open(board, false);
    if (!store) return notFound("This machine has no store of that board");
    return answerBy(store, withPath(request, rest), env);
  }

  const runnerStores: RunnerStores = {
    first,
    contexts: () => all().map((store) => store.ctx),
    boardIds: () => [...new Set([...stores.keys(), ...failures.keys()])],
    failure: (boardId) => failures.get(boardId) ?? null,
    workInFlight,

    async fetch(request, env, pairing) {
      const isCall = request.method === "POST" && /^\/mcp(\/|$)/.test(pathOf(request).path);
      if (pairing || !isCall) return answered(request, env, pairing);
      // As it arrives: what this machine connects to may change before the call is sent.
      const terms = first.outward?.callTerms() ?? null;
      // Before it is read, as it may cancel another agent's call.
      const refused = await refusedAtDoor(request, env);
      return refused ?? asAgentCall(request, terms, () => answered(request, env, undefined), refusedCall);
    },

    start() {
      started = true;
      for (const store of all()) startStore(store);
    },
    close() {
      closed = true;
      for (const store of all()) {
        store.stop?.();
        store.stop = null;
      }
      for (const store of stores.values()) store.ctx.db.close();
      first.db.close();
    },
  };
  deps.prepare?.(first, runnerStores);
  firstStore.fetch = deps.app(first);
  return runnerStores;
}
