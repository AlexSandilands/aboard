import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  BRAND,
  FLEET_CONNECT_PATH,
  FleetConnectInfo,
  SERVER_MOVE_KEEP_MS,
  SERVER_MOVE_KEY_HEADER,
  type ServerMoveHostInfo,
  type ServerMoveHostRequest,
  type ServerMoveSignIn,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { BoardFetch } from "../boards/host.ts";
import { SERVER_DB_FILE } from "../boards/onDisk.ts";
import type { Config } from "../config.ts";
import { AppError } from "../errors.ts";
import { isServerMoveApiPath } from "../http/movePaths.ts";
import { asInternal } from "../http/publicGuard.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import type { RunningServer } from "../server.ts";
import { runningServer } from "../serverFile.ts";
import { createConnectionFile } from "../fleet/runner/connectionFile.ts";
import { boardAddress } from "../fleet/shared/addresses.ts";
import { moveOrigin } from "./receiver.ts";
import { serveSocketPath } from "../integrations/signIn/serveSocket.ts";
import { readPrivateJson } from "../privateFile.ts";
import { forgetHostedMove, keepHostedMove, readHostedMove, standOf, type HostedMove } from "./hostedMove.ts";
import { SERVER_DATA_ITEMS, serverMoveDir, serverMovesRoot } from "./snapshot.ts";
import { removeSignInFile, signInFilePath, writeSignInFile, type StoredSignIn } from "./signInFile.ts";

// A joined machine's side of a server move to it (ADR 0043): its runner starts the new Cortex in its own process, on the
// data dir its service's Cortex would use, and passes the old Cortex's calls to it over its connection. At the switch it
// hands over to its service, which runs that Cortex from then on, this runner inside it.

export interface ServerMoveHosting {
  /** The runner's data dir: its connection file and its install. */
  readonly runnerHome: string;
  info(): Promise<ServerMoveHostInfo>;
  start(request: ServerMoveHostRequest): Promise<void>;
  stop(): Promise<void>;
  /** A call of the old Cortex's to the move API of the Cortex here. */
  relay(request: Request, path: string): Promise<Response>;
  /** The server this runner works for moved to `url`: it connects there, once that is the same server to its credential. */
  followServer(url: string): Promise<{ url: string }>;
  /** Deletes the copy a server that moved away left here, once its week is over. */
  deleteOld(moveId: string): Promise<void>;
  /** As the runner starts: sweeps now and once a minute until `close`. */
  resume(): void;
  /** Clears up after a move that ended while its Cortex wasn't running here, as this runner had stopped. */
  sweep(): Promise<void>;
  close(): Promise<void>;
}

export interface HostingDeps {
  /** The runner's data dir, where the service keeps its switches and the new Cortex's sign-in. */
  runnerHome: string;
  /** The config the service starts its Cortex with; null when this runner doesn't run in the service. */
  cortexConfig: () => Config | null;
  start(config: Config): Promise<RunningServer>;
  /** Switches the service to running the Cortex, this runner inside it. */
  switchToCortex(): void;
  /** A runner inside a Cortex: that Cortex's app, which the move API of a Move back reaches through it. */
  cortexHere?: () => BoardFetch | null;
  /** The machine's name on the owner's tailnet (`engine.tailnet.ts.net`), when Tailscale runs there. */
  tailnetName?: () => Promise<string | null>;
  /** How the runner checks the new address, for tests. */
  fetch?: typeof fetch;
  log: Logger;
  now: () => Date;
}

const FOLLOW_CHECK_MS = 15_000;
const SWEEP_MS = 60_000;
const run = promisify(execFile);

/** What `tailscale status` says this machine is called on its tailnet. */
export async function tailnetNameOfThisMachine(): Promise<string | null> {
  try {
    const { stdout } = await run("tailscale", ["status", "--json"], { timeout: 5_000 });
    const status = JSON.parse(stdout) as { Self?: { DNSName?: string }; BackendState?: string };
    if (status.BackendState && status.BackendState !== "Running") return null;
    return status.Self?.DNSName?.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * The moves that left the server here, each by the ids it goes by: its own, and the one the new Cortex made for it when
 * the owner allowed it there (`remoteId`), which the new Cortex asks by. `turnedOnAgain` says why the copy may hold work
 * the new Cortex doesn't, as this move left it: a board that runs again, one of those it archived that was restored
 * (which takes its moved mark off, `host.restore`) or whose mark names somewhere else, or a later move away from it. A
 * board archived before the move, which it didn't archive, is left out.
 */
function movedAway(
  homeDir: string,
  now: Date,
): { ids: string[]; keptUntil: string | null; turnedOnAgain: string | null }[] {
  const path = join(homeDir, SERVER_DB_FILE);
  if (!existsSync(path)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare("SELECT id, data_json, created_at FROM server_moves WHERE side = 'from' AND state = 'done'")
      .all() as Array<{ id: string; data_json: string; created_at: string }>;
    // A list that can't be read says nothing either way, so it counts as turned on.
    type BoardRow = { id: string; archived_at: string | null; moved_json: string | null };
    let boards: BoardRow[] | null = null;
    try {
      boards = db.prepare("SELECT id, archived_at, moved_json FROM boards").all() as BoardRow[];
    } catch {
      // As above.
    }
    const TURNED_ON =
      "A board of the copy here was turned on again after the move, so it may have work the new Cortex doesn't: it stays. Delete it on this machine if it is done with";
    return rows.map((row) => {
      const data = JSON.parse(row.data_json) as {
        keptUntil?: string | null;
        remoteId?: string;
        address?: string;
        to?: string;
        archived?: string[];
      };
      const went = new Set([data.address, data.to].filter((to): to is string => Boolean(to)));
      const movedTo = (json: string | null) => {
        try {
          return json ? ((JSON.parse(json) as { to?: string }).to ?? null) : null;
        } catch {
          return null;
        }
      };
      const ownBoards = new Set(data.archived ?? []);
      let turnedOnAgain: string | null = null;
      if (rows.some((other) => other.id !== row.id && other.created_at > row.created_at)) {
        turnedOnAgain =
          "The server moved again from this copy after that move: delete it by the later move, if its week is over";
      } else if (
        !boards ||
        boards.some(
          (board) =>
            board.archived_at === null ||
            (ownBoards.has(board.id) && (board.moved_json === null || !went.has(movedTo(board.moved_json) ?? ""))),
        )
      ) {
        turnedOnAgain = TURNED_ON;
      }
      return {
        ids: data.remoteId ? [row.id, data.remoteId] : [row.id],
        keptUntil: data.keptUntil ?? new Date(now.getTime() + SERVER_MOVE_KEEP_MS).toISOString(),
        turnedOnAgain,
      };
    });
  } catch {
    // A database from before server moves, or none that opens: nothing moved away from it.
    return [];
  } finally {
    db?.close();
  }
}

/**
 * A move's sign-in with the provider's secrets this machine kept of it: the old Cortex sends them once, and starts the
 * new one again without them when this runner was started again before the switch.
 */
const withKeptSecrets = (signIn: ServerMoveSignIn, kept: StoredSignIn | null): ServerMoveSignIn =>
  kept?.kind === signIn.kind && kept.publicUrl === signIn.publicUrl
    ? { ...signIn, oidc: signIn.oidc ?? kept.oidc, workos: signIn.workos ?? kept.workos }
    : signIn;

export function createServerMoveHosting(deps: HostingDeps): ServerMoveHosting {
  const { log } = deps;
  let hosted: { move: HostedMove; from: string; server: RunningServer } | null = null;
  let sweeping: NodeJS.Timeout | undefined;
  /** Its starts and stops, one after the other: a start finds the port and the data of the one before free. */
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work, work);
    last = mine.catch(() => undefined);
    return mine;
  };

  const receiverOf = (server: RunningServer) => {
    const moves = (server.boards as BoardHost | null)?.serverMoves;
    if (!moves) throw new AppError("INTERNAL", "The Cortex started here takes no server move");
    return moves.receiver;
  };

  async function startHere(request: ServerMoveHostRequest): Promise<void> {
    const base = deps.cortexConfig();
    if (!base) {
      throw new AppError(
        "CONFLICT",
        `This machine's runner doesn't run in ${BRAND.name}'s background service, which keeps a Cortex running after a reboot. Install the service there first`,
      );
    }
    const other = await runningServer(base.homeDir);
    if (other) throw new AppError("CONFLICT", `A server runs on this machine's Cortex data already, at ${other.url}`);
    if (request.signIn.kind === "local" && !request.backFrom) {
      throw new AppError("VALIDATION", "A Cortex moved here signs in otherwise than local");
    }
    // This runner started again since it first started that Cortex: what was here before the move is what it kept then.
    const left = readHostedMove(deps.runnerHome);
    const again = left?.moveId === request.moveId ? left : null;
    // Kept across tries of the same move, so the cookies its sign-in set stay good.
    const kept = readPrivateJson(signInFilePath(deps.runnerHome)) as StoredSignIn | null;
    // A Move back goes onto the data here as it signed in before; a move of another server brought nothing to keep.
    const move: HostedMove = again ?? {
      moveId: request.moveId,
      homeDir: base.homeDir,
      before: request.backFrom ? kept : null,
    };
    if (!again) keepHostedMove(deps.runnerHome, move);
    // Move back: the Cortex goes back onto its own data as it signed in here before, Tailscale say, not as the request
    // has it. Without a file it was the service's own, `local`, which the request names with the secret to keep.
    if (!(request.backFrom && kept)) {
      const cookieSecret = kept?.cookieSecret ?? randomBytes(32).toString("base64url");
      writeSignInFile(deps.runnerHome, { ...withKeptSecrets(request.signIn, kept), cookieSecret });
    }
    let server: RunningServer | null = null;
    try {
      // This runner is already running: the Cortex starts without one of its own until the service runs it.
      const config: Config = { ...deps.cortexConfig()!, localRunner: null };
      server = await deps.start(config);
      receiverOf(server).acceptKey({
        moveId: request.moveId,
        keyHash: request.keyHash ?? "",
        from: request.from,
        backFrom: request.backFrom,
      });
    } catch (error) {
      await server?.close();
      // As it was before: the Cortex this data belongs to signs in as it did.
      if (kept) writeSignInFile(deps.runnerHome, kept);
      else removeSignInFile(deps.runnerHome);
      if (!again) forgetHostedMove(deps.runnerHome);
      throw error;
    }
    const started = server;
    hosted = { move, from: request.from, server: started };
    started.onServerMove({
      stopsAfterMove: false,
      // The old Cortex asks for this too, unless it can't reach this machine then.
      ended: (moveId) => {
        if (moveId !== request.moveId) return;
        void inTurn(async () => {
          if (hosted?.server === started) await stopHosted();
        }).catch((error: unknown) =>
          log.warn(`[server-moves] couldn't stop the Cortex of a move that ended: ${messageOf(error)}`),
        );
      },
      relaunch: () => {
        void (async () => {
          await started.close();
          if (hosted?.server === started) hosted = null;
          forgetHostedMove(deps.runnerHome);
          // The service starts the Cortex on the copy, this runner inside it, once this runner's runs have ended.
          deps.switchToCortex();
          logInfo(log, "server-moves", "the copy is in place: the service runs this machine's Cortex now");
        })().catch((error: unknown) =>
          log.warn(`[server-moves] couldn't hand over to the service: ${messageOf(error)}`),
        );
      },
    });
    logInfo(log, "server-moves", `started a Cortex on ${started.url} for the move of the server at ${request.from}`);
  }

  async function stopHosted(): Promise<void> {
    const current = hosted;
    if (!current) return;
    hosted = null;
    await current.server.close();
    clearUp(current.move);
    logInfo(log, "server-moves", "the move here ended before the switch: its Cortex is stopped");
  }

  /** Puts back what was here before a move that ended before the switch. Forgotten last, so one cut short goes on. */
  function clearUp({ moveId, homeDir, before }: HostedMove): void {
    if (before) writeSignInFile(deps.runnerHome, before);
    else removeSignInFile(deps.runnerHome);
    // Gone already when that Cortex heard of the end.
    rmSync(serverMoveDir(homeDir, moveId), { recursive: true, force: true });
    forgetHostedMove(deps.runnerHome);
  }

  /** What a move left here as this runner stopped, for a Cortex that runs no more: `now` whether it ended or not. */
  async function clearLeft(now = false): Promise<void> {
    const left = hosted ? null : readHostedMove(deps.runnerHome);
    // A Cortex on that data clears up by itself, and signs in with the file here.
    if (!left || deps.cortexHere?.() || (await runningServer(left.homeDir))) return;
    const stands = standOf(left, deps.now());
    if (stands === "switched") return forgetHostedMove(deps.runnerHome);
    if (stands === "copying" && !now) return;
    clearUp(left);
    logInfo(log, "server-moves", "cleared up after a move here that ended while this runner was stopped");
  }

  const sweep = () => inTurn(() => clearLeft());

  return {
    runnerHome: deps.runnerHome,
    async info() {
      let config: Config | null;
      try {
        config = deps.cortexConfig();
      } catch (error) {
        config = null;
        logInfo(log, "server-moves", `this machine's Cortex settings don't load: ${messageOf(error)}`);
      }
      const tailnetName = (await deps.tailnetName?.()) ?? null;
      const platform = process.platform;
      if (!config) {
        return {
          service: false,
          platform,
          tailnetName,
          port: 0,
          serveSocket: null,
          dataDir: "empty",
          why: `Its runner doesn't run in ${BRAND.name}'s background service, which keeps the server running after a reboot. Install the service there first`,
        };
      }
      const other = hosted ? null : await runningServer(config.homeDir);
      const away = movedAway(config.homeDir, deps.now());
      const dataDir = other || deps.cortexHere?.() ? "in-use" : away.length > 0 ? "moved-away" : "empty";
      return {
        service: true,
        platform,
        tailnetName,
        port: config.port,
        serveSocket: process.platform === "win32" ? null : serveSocketPath(config.homeDir),
        dataDir,
        why: dataDir === "in-use" ? "A Cortex runs there already" : null,
      };
    },

    start: (request) =>
      inTurn(async () => {
        if (hosted?.move.moveId === request.moveId) return;
        if (hosted && hosted.from !== request.from) throw new AppError("CONFLICT", "Another server is moving here");
        // A server makes one move at a time: its earlier one ended while this machine couldn't be told.
        await stopHosted();
        if (readHostedMove(deps.runnerHome)?.moveId !== request.moveId) await clearLeft(true);
        await startHere(request);
      }),

    stop: () => inTurn(stopHosted),

    async relay(request, path) {
      // The move API only: the call goes past the Cortex's guard, and only the move's key may open what it reaches.
      // Whoever reaches this runner's machine API (its server, a pairing token) gets nothing else of that Cortex.
      if (!isServerMoveApiPath(path)) {
        return Response.json(
          { error: { code: "NOT_FOUND", message: "Only the server move's calls pass here" } },
          { status: 404 },
        );
      }
      // The Cortex this runner started for the move, or, for a runner inside a Cortex, that one (a Move back to it).
      const target = hosted ? hosted.server.fetch : (deps.cortexHere?.() ?? null);
      if (!target) {
        return Response.json(
          { error: { code: "NOT_FOUND", message: "No Cortex is moving here, or it is starting again" } },
          { status: 503 },
        );
      }
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("authorization");
      const key = headers.get(SERVER_MOVE_KEY_HEADER);
      headers.delete(SERVER_MOVE_KEY_HEADER);
      if (key) headers.set("authorization", `Bearer ${key}`);
      const inner = new Request(new URL(`${path}${url.search}`, url), {
        method: request.method,
        headers,
        ...(request.method === "GET" || request.method === "HEAD"
          ? {}
          : { body: new Uint8Array(await request.arrayBuffer()) }),
      });
      // Its guard answers its own address, and the call comes through this runner, which the old Cortex reached with
      // its connection: it goes past the guard. The move's key still opens it.
      return target(asInternal(inner));
    },

    async followServer(url) {
      const origin = moveOrigin(url);
      if (!origin) throw new AppError("VALIDATION", "That isn't an address to connect to");
      const file = createConnectionFile(deps.runnerHome);
      const current = file.read();
      if (!current) throw new AppError("CONFLICT", "This runner isn't connected to a server by itself");
      // The same board at the new address: boards keep their ids when the server moves.
      const next = `${origin}${boardAddress(current.url).slice(new URL(current.url).origin.length)}`;
      if (next === current.url) return { url: next };
      let info: FleetConnectInfo;
      try {
        const res = await (deps.fetch ?? fetch)(`${next}${FLEET_CONNECT_PATH}`, {
          headers: { authorization: `Bearer ${current.token}`, accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(FOLLOW_CHECK_MS),
        });
        if (!res.ok) throw new Error(`it answered ${res.status}`);
        info = FleetConnectInfo.parse(await res.json());
      } catch (error) {
        throw new AppError("CONFLICT", `${next} doesn't take this machine's credential: ${messageOf(error)}`);
      }
      if (info.id !== BRAND.id || info.board.instanceId !== current.board.instanceId) {
        throw new AppError("CONFLICT", `${next} is another server than the one this machine works for`);
      }
      // The connection follows the file within seconds (outward.ts), with the same credential.
      file.write({ ...current, url: next, board: info.board });
      logInfo(log, "fleet", `the server moved: connecting to ${next}`);
      return { url: next };
    },

    async deleteOld(moveId) {
      const config = deps.cortexConfig();
      if (!config) throw new AppError("CONFLICT", "No Cortex data here");
      if (hosted || (await runningServer(config.homeDir)) || deps.cortexHere?.()) {
        throw new AppError("CONFLICT", "A Cortex runs on that data now");
      }
      const left = movedAway(config.homeDir, deps.now()).find((m) => m.ids.includes(moveId));
      if (!left) throw new AppError("NOT_FOUND", "No copy of that move is here");
      if (left.keptUntil && Date.parse(left.keptUntil) > deps.now().getTime()) {
        throw new AppError("CONFLICT", "Its week isn't over: Move back may still need it");
      }
      if (left.turnedOnAgain) throw new AppError("CONFLICT", left.turnedOnAgain);
      for (const item of SERVER_DATA_ITEMS) rmSync(join(config.homeDir, item), { recursive: true, force: true });
      rmSync(serverMovesRoot(config.homeDir), { recursive: true, force: true });
      removeSignInFile(deps.runnerHome);
      logInfo(log, "server-moves", `deleted the copy the server left here when it moved away`);
    },

    resume() {
      const sweepNow = () =>
        void sweep().catch((error: unknown) =>
          log.warn(`[server-moves] couldn't clear up after a move here, tried again later: ${messageOf(error)}`),
        );
      sweepNow();
      sweeping = setInterval(sweepNow, SWEEP_MS).unref();
    },

    sweep,

    close: () => {
      clearInterval(sweeping);
      return inTurn(async () => {
        const current = hosted;
        hosted = null;
        await current?.server.close();
      });
    },
  };
}
