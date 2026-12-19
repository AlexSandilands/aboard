import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  FLEET_SERVER_MOVE_PATH,
  FLEET_SERVER_MOVE_RELAY_PATH,
  SERVER_LAUNCHER_NAME,
  SERVER_MOVE_ALLOW_PATH,
  SERVER_MOVE_ARRIVE_MS,
  SERVER_MOVE_BACK_PATH,
  SERVER_MOVE_HELLO_PATH,
  SERVER_MOVE_KEEP_MS,
  SERVER_MOVE_KEY_HEADER,
  SERVER_MOVE_KEY_PATH,
  SERVER_MOVE_PROTOCOL,
  SERVER_MOVES_PATH,
  ServerMoveHello,
  ServerMoveHostInfo,
  ServerMoveKey,
  ServerMoveMissing,
  ServerMoveReceiverStatus,
  isServerMoveOver,
  type ArrivedServerView,
  type BoardMoveRefusal,
  type CurrentServerMove,
  type ServerMoveHostRequest,
  type ServerMoveManifest,
  type ServerMoveMachine,
  type ServerMovePreview,
  type ServerMoveRunnerView,
  type ServerMoveSecrets,
  type ServerMoveSignIn,
  type ServerMoveStage,
  type ServerMoveTarget,
  type ServerMoveView,
  type StartedServerMove,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import { boardFolder } from "../boards/folders.ts";
import { migrationNames } from "../db/database.ts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import type { ServerMachineRecord } from "../db/repos/serverMachines.ts";
import { SERVER_SCHEMA_VERSION } from "../db/serverDatabase.ts";
import { AppError } from "../errors.ts";
import type { SecretsService } from "../services/secrets.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { moveRefusals } from "./checks.ts";
import { publicOrigin } from "../signInConfig.ts";
import { RETURN_KEY_SECRET, keyHashOf, moveOrigin, newServerMoveId, type ReceiverData } from "./receiver.ts";
import { deviceOfMachine, machinesOf, repointMachines, requestMachine } from "./runners.ts";
import { makeSnapshot, readPart, serverMoveDir, sourceOf, type SnapshotBoard } from "./snapshot.ts";

// The old Cortex's side of a server move (ADR 0043, docs/features/server-moves.md). It makes every call: to a Cortex
// the owner installed, at its address, or to the one a joined machine's runner starts for the move, over that runner's
// connection. Every step can be taken again after a lost answer or a restart.

/** What the old Cortex keeps of a move beside the columns. */
export interface SenderData {
  stage: ServerMoveStage;
  targetKind: ServerMoveTarget["kind"];
  /** Where it goes, in words. */
  to: string;
  machineId?: string | null;
  /** Moving to a machine: how its Cortex signs in, without a provider's secrets, which stay in memory (`providerSecrets`). */
  signIn?: ServerMoveSignIn | null;
  /** The new Cortex's address. */
  address: string | null;
  /** Moving to an installed Cortex: the owner's yes in the browser. */
  secret?: string;
  state?: string;
  key?: string;
  /** The move's id on the new Cortex (the same as here, but for an installed one). */
  remoteId?: string;
  /** Moving back: the move that brought the server here. */
  backFrom?: string | null;
  /**
   * After the switch the new Cortex is reached only through its machine's runner: a Move back to a machine's Cortex
   * at no https address of its own. That runner then stays here until Finish, as the way to it. Unset on moves
   * started before it was recorded, which went by the sign-in (`local`).
   */
  viaRunner?: boolean;
  error: string | null;
  /**
   * A device or passkey was revoked here while rolling back: only this host has the revoke, so the move doesn't go on
   * at the new one, and the roll back carries on until it lets it.
   */
  revokedHere?: boolean;
  refusals: BoardMoveRefusal[];
  /** The boards this move archived, which it turns back on if it doesn't go ahead. */
  archived?: string[];
  manifest?: ServerMoveManifest;
  progress: { done: number; total: number } | null;
  /** Commit was asked for: the new Cortex may run on the copy from then on. */
  commitSent?: boolean;
  switchedAt?: string;
  /** Confirm was asked for: the new Cortex may run its boards from then on, so this one never turns its own back on. */
  confirmSent?: boolean;
  confirmed?: boolean;
  setupLink?: string | null;
  runners: ServerMoveRunnerView[];
  ownerSignedIn: boolean;
  connectCommand?: string | null;
  keptUntil?: string | null;
  /** Why the move is to be ended, once the new Cortex can be told. */
  aborting?: string;
  dismissed?: boolean;
}

/** The new Cortex can't be reached, or failed for a while: the step is tried again later. */
class Unreachable extends Error {}
/** The new Cortex refused a call, with the status it answered. */
class Refused extends AppError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super("CONFLICT", message);
  }
}
/**
 * The new Cortex knows neither this move nor its credential (401, 404): rebuilt empty, say. While rolling back, that is
 * as good as gone, so the owner can end it here.
 */
const forgotMove = (error: unknown): boolean =>
  error instanceof Refused && (error.status === 401 || error.status === 404);

/** Whether the calls to the new Cortex go through its machine's runner after the switch too. */
const viaRunner = (data: SenderData): boolean =>
  data.targetKind === "machine" && (data.viaRunner ?? data.signIn?.kind === "local");

/** The owner cancelled the move while a step was under way. */
class Aborted extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** A bring or import under way: the copy would miss its boards, and an undo here would leave them there. */
const BRINGING = "Boards are being brought in. Wait for that to end, then move the server.";
const ALLOW_MS = 10 * 60_000;
/** Where a move ends: nothing is sent to the new Cortex with its key after these. */
const ENDED = new Set<ServerMoveStage>(["failed", "cancelled", "rolled-back", "done"]);
const CALL_TIMEOUT_MS = 60_000;
const TRIES = 3;
const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
/** How often the new Cortex is asked how the runners and the owner's sign-in are doing, while the owner checks. */
const VERIFY_EVERY_MS = 5_000;
const challengeOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

export interface ServerMoveSender {
  preview(): Promise<ServerMovePreview>;
  /**
   * Starts a move. To an installed Cortex, also the address the owner opens there to allow it. `replace` names a move
   * waiting for its owner that this one replaces; without it, a waiting move refuses the start.
   */
  start(target: ServerMoveTarget, ownAddress: string, replace: string | null): Promise<StartedServerMove>;
  /** The new Cortex's answer, as the owner's browser brings it back. Starts the move on a yes. */
  allowed(answer: { state?: string; code?: string; error?: string }): Promise<ServerMoveView | null>;
  current(): CurrentServerMove;
  /** A move away is under way, before the owner finishes or rolls it back. */
  leaving(): boolean;
  /** Where the server is moving to, or moved to within the week while every board here is archived; null otherwise. */
  /** Where the server is moving or moved; `rollingBack` while the owner has asked for it back here. */
  goingTo(): { address: string; done: boolean; rollingBack: boolean } | null;
  /** A revoke here while rolling back: kept on the move (`SenderData.revokedHere`). */
  revokedHere(): void;
  retry(id: string): ServerMoveView;
  cancel(id: string): Promise<ServerMoveView>;
  /** The owner checked the new host: the move is done, and the old copy stays for a week. */
  finish(id: string): Promise<ServerMoveView>;
  /** The owner goes back: the new Cortex goes off and sends the runners back, and this one turns on again. */
  rollback(id: string): Promise<ServerMoveView>;
  dismiss(id: string): void;
  /** Deletes the copy a move here left on its machine, after the week. */
  deleteOld(moveId: string): Promise<void>;
  resume(): void;
  /**
   * A finished move's week, while every board here is archived: machines that come back connect to them, to be told
   * where the server went.
   */
  sendingOn(): boolean;
  /** Tells machines that come back while the server is elsewhere where it went. */
  sweep(): Promise<void>;
  close(): void;
}

export interface SenderDeps {
  host: BoardHost;
  /** What the new Cortex is asked over: http for an installed one, a machine's connection for the rest. */
  fetch?: typeof fetch;
  /** The machine this Cortex's own runner is (ADR 0041), which follows the server only once the move is done. */
  ownMachine: () => { id: string; name: string } | null;
  /** This Cortex stops once the move is done: it is this computer's, in its service or the desktop app. */
  stopsAfterMove: boolean;
  /** Stops this Cortex, once the move is done and its runner follows. */
  stopHere: (newAddress: string) => void;
  /** Marks, on the receiving side's record, that the old copy is gone. */
  oldDeleted: (moveId: string) => void;
  timing?: ServerMoveTiming;
  log: Logger;
  now: () => Date;
}

/** Tests: how long a move waits between its tries and checks, which a real one spaces out over seconds to minutes. */
export interface ServerMoveTiming {
  /** The waits before each try again of a step that failed; the last one repeats. */
  retryMs?: readonly number[];
  /** How often the new host is checked while the owner verifies it. */
  verifyEveryMs?: number;
  /** How often a rolled-back receiver sends its machines back to the old Cortex. */
  sendBackEveryMs?: number;
}

export function createServerMoveSender(deps: SenderDeps): ServerMoveSender {
  const { host, log, now } = deps;
  const { store, config } = host;
  const doFetch = deps.fetch ?? fetch;
  const retryMs = deps.timing?.retryMs ?? RETRY_MS;
  const verifyEveryMs = deps.timing?.verifyEveryMs ?? VERIFY_EVERY_MS;
  const driving = new Map<string, Promise<void>>();
  const timers = new Map<string, NodeJS.Timeout>();
  const attempts = new Map<string, number>();
  /** Moves the owner is taking back: no attempt starts on them meanwhile, or it could confirm the new host. */
  const takingBack = new Set<string>();
  let verifyTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const dataOf = (move: ServerMoveRecord) => move.data as unknown as SenderData;
  const recordOf = (id: string): ServerMoveRecord => {
    const move = store.serverMoves.get(id);
    if (!move || move.side !== "from") throw new AppError("NOT_FOUND", "No such move");
    return move;
  };
  /** Sign-in secrets for a machine's Cortex, until it has started: never written to the database. */
  const providerSecrets = new Map<string, Pick<ServerMoveSignIn, "oidc" | "workos">>();
  const save = (id: string, change: Partial<SenderData>): ServerMoveRecord => {
    const move = recordOf(id);
    let data = { ...dataOf(move), ...change };
    // The move's key and the browser's secrets open nothing once it is over; the server's database keeps no copy.
    if (ENDED.has(data.stage)) {
      data = { ...data, key: undefined, secret: undefined, state: undefined };
      providerSecrets.delete(id);
    }
    const next = { ...move, state: data.stage, data: data as unknown as Record<string, unknown> };
    next.updatedAt = now().toISOString();
    store.write(() => store.serverMoves.put(next));
    return next;
  };
  const ownAddress = () =>
    config.signIn ? publicOrigin(config.signIn, config.port) : `http://127.0.0.1:${config.port}`;

  function viewOf(move: ServerMoveRecord): ServerMoveView {
    const data = dataOf(move);
    return {
      id: move.id,
      to: data.to,
      targetKind: data.targetKind,
      address: data.address,
      stage: data.stage,
      progress: data.progress,
      error: data.error,
      refusals: data.refusals,
      signIn: data.signIn?.kind ?? null,
      setupLink: data.setupLink ?? null,
      runners: data.runners,
      connectCommand: data.connectCommand ?? null,
      ownerSignedIn: data.ownerSignedIn,
      keptUntil: data.keptUntil ?? null,
      startedAt: move.createdAt,
      updatedAt: move.updatedAt,
    };
  }

  // --- Talking to the new Cortex ---

  const machineOf = (id: string | null | undefined): ServerMachineRecord => {
    const machine = machinesOf(host).find((m) => m.id === id);
    if (!machine) throw new AppError("NOT_FOUND", "That machine isn't one of this server's any more");
    return machine;
  };

  /** A call to the new Cortex's move API: over the machine's connection until the switch, then at its address. */
  async function call(
    move: ServerMoveRecord,
    method: string,
    path: string,
    { json: payload, bytes, direct = false }: { json?: unknown; bytes?: Uint8Array; direct?: boolean } = {},
  ): Promise<Response> {
    const data = dataOf(move);
    const headers: Record<string, string> = { authorization: `Bearer ${data.key}` };
    let body: RequestInit["body"];
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(payload);
    } else if (bytes) {
      headers["content-type"] = "application/octet-stream";
      body = new Uint8Array(bytes);
    }
    let res: Response;
    try {
      // Over the machine's connection until the switch; after it at the new address, unless only its runner reaches it.
      if (data.targetKind === "machine" && (!direct || viaRunner(data))) {
        const { authorization: _key, ...rest } = headers;
        res = await requestMachine(
          host,
          machineOf(data.machineId),
          `${FLEET_SERVER_MOVE_RELAY_PATH}${path}`,
          {
            method,
            headers: { ...rest, [SERVER_MOVE_KEY_HEADER]: data.key! },
            ...(body === undefined ? {} : { body }),
          },
          CALL_TIMEOUT_MS,
        );
      } else {
        res = await doFetch(`${data.address}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
          signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
      }
    } catch (error) {
      throw new Unreachable(`The new Cortex doesn't answer: ${messageOf(error)}`);
    }
    if (res.status >= 500 && res.status !== 501) {
      throw new Unreachable(`The new Cortex answered ${res.status}: ${await errorText(res)}`);
    }
    return res;
  }

  async function errorText(res: Response): Promise<string> {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
    const error = body?.error;
    return typeof error === "string" ? error : (error?.message ?? `it answered ${res.status}`);
  }

  async function json(
    move: ServerMoveRecord,
    method: string,
    path: string,
    init?: { json?: unknown; bytes?: Uint8Array; direct?: boolean },
  ): Promise<unknown> {
    const res = await call(move, method, path, init);
    if (!res.ok) throw new Refused(res.status, await errorText(res));
    return res.status === 204 ? null : await res.json();
  }

  const remotePath = (move: ServerMoveRecord, rest = "") =>
    `${SERVER_MOVES_PATH}/${dataOf(move).remoteId ?? move.id}${rest}`;

  async function hello(move: ServerMoveRecord): Promise<void> {
    const res = await call(move, "GET", SERVER_MOVE_HELLO_PATH);
    if (!res.ok)
      throw new AppError("CONFLICT", "That address doesn't take a server move: is it a Cortex, and up to date?");
    const parsed = ServerMoveHello.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AppError("CONFLICT", "That address doesn't answer as a Cortex");
    checkHello(parsed.data);
  }

  function checkHello(answer: ServerMoveHello): void {
    if (answer.protocol !== SERVER_MOVE_PROTOCOL) {
      throw new AppError(
        "CONFLICT",
        `The new Cortex moves servers another way (protocol ${answer.protocol}, this one ${SERVER_MOVE_PROTOCOL}): update the older one`,
      );
    }
    const ours = migrationNames().at(-1)!;
    if (
      answer.serverSchema < SERVER_SCHEMA_VERSION ||
      Number.parseInt(answer.boardSchema, 10) < Number.parseInt(ours, 10)
    ) {
      throw new AppError("CONFLICT", "The new Cortex is older than this one and can't read its data: update it first");
    }
  }

  async function receiverStatus(move: ServerMoveRecord, direct = false): Promise<ServerMoveReceiverStatus> {
    return ServerMoveReceiverStatus.parse(await json(move, "GET", remotePath(move), { direct }));
  }

  // --- Checks ---

  /** What stands in the way of the server leaving now: work on any board, here or on a machine, a project's move. */
  function refusals(): BoardMoveRefusal[] {
    const found: BoardMoveRefusal[] = [];
    for (const { id, name, archived } of host.readable()) {
      const ctx = archived ? null : host.moving.contextOf(id);
      if (!ctx) continue;
      for (const refusal of moveRefusals(ctx)) {
        found.push({ ...refusal, items: refusal.items.map((item) => `${name}: ${item}`) });
      }
    }
    if (store.projectMoves.open().length > 0) {
      found.push({
        kind: "running",
        message: "A project is being moved. Wait for that move to end, then move the server.",
        items: [],
      });
    }
    if (host.bringing?.underWay()) found.push({ kind: "running", message: BRINGING, items: [] });
    return found;
  }

  const underway = (): ServerMoveRecord | undefined =>
    store.serverMoves.all("from").find((m) => {
      const stage = dataOf(m).stage;
      if (isServerMoveOver(stage)) return false;
      return stage !== "allowing" || Date.parse(m.createdAt) + ALLOW_MS > now().getTime();
    });

  // --- Driving it ---

  function fail(id: string, error: string, found: BoardMoveRefusal[] = []): void {
    save(id, { stage: "failed", error, refusals: found, progress: null, secret: undefined, state: undefined });
    log.warn(`[server-moves] the move failed: ${error}`);
  }

  /** Turns back on every board this move archived. */
  async function turnBackOn(id: string): Promise<void> {
    for (const boardId of dataOf(recordOf(id)).archived ?? []) await host.moving.stay(boardId);
    save(id, { archived: [] });
  }

  /** Ends a move before the switch: the new Cortex drops the copy, the boards here run again. */
  async function abort(id: string, why: string, stage: "failed" | "cancelled"): Promise<void> {
    const move = recordOf(id);
    const data = dataOf(move);
    if (data.remoteId || data.targetKind === "machine") {
      await json(move, "POST", remotePath(move, "/cancel"), { json: { why } }).catch(() => undefined);
    }
    if (data.targetKind === "machine" && data.machineId) {
      await requestMachine(host, machineOf(data.machineId), FLEET_SERVER_MOVE_PATH, { method: "DELETE" }).catch(
        () => undefined,
      );
    }
    await turnBackOn(id);
    rmSync(serverMoveDir(config.homeDir, id), { recursive: true, force: true });
    if (stage === "cancelled") save(id, { stage, error: null, progress: null });
    else fail(id, `${why}. The server runs here again, as it was.`);
  }

  function stopIfAborting(id: string): void {
    const why = dataOf(recordOf(id)).aborting;
    if (why) throw new Aborted(why);
  }

  async function startOnMachine(id: string): Promise<void> {
    const move = recordOf(id);
    const data = dataOf(move);
    const machine = machineOf(data.machineId);
    const info = await hostInfo(machine);
    if (!info) throw new Unreachable(`${machine.name} isn't connected`);
    const why = cantHost(info, Boolean(data.backFrom));
    if (why) throw new AppError("CONFLICT", why);
    const kept = providerSecrets.get(id);
    const signIn = { ...data.signIn!, ...kept };
    if ((signIn.kind === "oidc" && !signIn.oidc) || (signIn.kind === "workos" && !signIn.workos)) {
      throw new AppError(
        "CONFLICT",
        `This server started again before ${machine.name} started its Cortex, and the sign-in's secret is kept only until then. Start the move again`,
      );
    }
    const request: ServerMoveHostRequest = {
      moveId: move.id,
      keyHash: keyHashOf(data.key!),
      backFrom: data.backFrom ?? null,
      signIn,
      from: ownAddress(),
    };
    let res: Response;
    try {
      res = await requestMachine(host, machine, FLEET_SERVER_MOVE_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
    } catch (error) {
      throw new Unreachable(`${machine.name} doesn't answer: ${messageOf(error)}`);
    }
    if (!res.ok) throw new AppError("CONFLICT", `${machine.name} can't start the new Cortex: ${await errorText(res)}`);
    // What the new Cortex needs of them is in its own settings now.
    providerSecrets.delete(id);
  }

  async function sendCopy(id: string): Promise<void> {
    let move = recordOf(id);
    let data = dataOf(move);
    const out = join(serverMoveDir(config.homeDir, id), "out");
    if (!data.manifest || !existsSync(out)) {
      const boards: SnapshotBoard[] = store.boards.all().map((record) => ({
        id: record.id,
        name: record.name,
        active: (data.archived ?? []).includes(record.id),
        folder: boardFolder(config, record),
      }));
      const made = makeSnapshot(config.homeDir, boards, out);
      const manifest: ServerMoveManifest = {
        from: ownAddress(),
        files: made.files,
        boards: made.boards,
        counts: made.counts,
        serverSchema: SERVER_SCHEMA_VERSION,
        boardSchema: migrationNames().at(-1)!,
      };
      move = save(id, { manifest });
      data = dataOf(move);
    }
    const manifest = data.manifest!;
    const missing = ServerMoveMissing.parse(await json(move, "POST", remotePath(move, "/files"), { json: manifest }));
    const total = manifest.files.length;
    let done = total - missing.files.length;
    save(id, { progress: { done, total } });
    for (const [fileIndex, parts] of missing.files) {
      const file = manifest.files[fileIndex]!;
      const source = sourceOf(config.homeDir, out, file);
      for (const index of parts) {
        stopIfAborting(id);
        await sendPart(recordOf(id), fileIndex, index, readPart(source, file, index));
      }
      done += 1;
      save(id, { progress: { done, total } });
    }
    await json(recordOf(id), "PUT", remotePath(move, "/secrets"), { json: secretsOf() });
  }

  async function sendPart(move: ServerMoveRecord, fileIndex: number, index: number, bytes: Buffer): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await json(move, "PUT", remotePath(move, `/files/${fileIndex}/${index}`), { bytes });
        return;
      } catch (error) {
        if (!(error instanceof Unreachable) || tries >= TRIES) throw error;
      }
    }
  }

  /** The secrets of the server and every board, open, for the new Cortex to seal again. */
  function secretsOf(): ServerMoveSecrets {
    const open = (names: string[], service: SecretsService) =>
      Object.fromEntries(
        names.flatMap((name) => {
          const secret = service.get(name);
          return secret.state === "ok" ? [[name, secret.value]] : [];
        }),
      );
    const boards: ServerMoveSecrets["boards"] = {};
    let server: Record<string, string> = {};
    for (const board of host.readable()) {
      const ctx = host.moving.contextOf(board.id);
      if (!ctx) continue;
      if (Object.keys(server).length === 0) server = open(store.secrets.names(), ctx.services.serverSecrets);
      const names = (ctx.db.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map(
        (row) => row.name,
      );
      boards[board.id] = open(names, ctx.services.secrets);
    }
    return { server, boards };
  }

  /** The machine target's address must reach the new Cortex before the switch, or nobody could use it after. */
  async function reachable(id: string): Promise<void> {
    const move = recordOf(id);
    const data = dataOf(move);
    if (data.targetKind !== "machine" || viaRunner(data)) return;
    let res: Response;
    try {
      res = await doFetch(`${data.address}${SERVER_MOVE_HELLO_PATH}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new Unreachable(
        `${data.address} doesn't reach the new Cortex yet (${messageOf(error)}). On ${data.to}, put it behind its address, ` +
          (data.signIn?.kind === "tailscale"
            ? "with `tailscale serve --bg unix:<its Cortex data folder>/serve/tailscale.sock`, where Tailscale sign-in believes who serve names"
            : `such as \`tailscale serve --bg ${data.address?.startsWith("https://") ? "" : "--http=80 "}http://127.0.0.1:<its port>\``),
      );
    }
    if (!res.ok) throw new Unreachable(`${data.address} answers ${res.status}, not as the new Cortex`);
  }

  async function step(id: string): Promise<void> {
    let move = recordOf(id);
    let data = dataOf(move);
    if (isServerMoveOver(data.stage) || data.stage === "allowing" || data.stage === "verifying") return;
    if (data.aborting && !data.commitSent) return abort(id, data.aborting, "cancelled");
    if (data.stage === "rolling-back") return rollBack(id);
    try {
      if (!data.commitSent) {
        if (data.targetKind === "machine" && !data.remoteId) {
          save(id, { stage: "starting" });
          await startOnMachine(id);
          move = save(id, { remoteId: id });
          data = dataOf(move);
        }
        save(id, { stage: "checking" });
        await hello(recordOf(id));
        if (!data.archived?.length) {
          const found = refusals();
          if (found.length > 0) {
            await abort(id, "Something is at work here", "failed");
            save(id, { refusals: found, error: "The server can't move now. Nothing changed." });
            return;
          }
          save(id, { stage: "archiving" });
          await archiveAll(id);
        }
        const status = await receiverStatus(recordOf(id));
        if (status.state === "cancelled") throw new AppError("CONFLICT", `The new Cortex cancelled it: ${status.why}`);
        if (status.state === "allowed") {
          save(id, { stage: "copying" });
          await sendCopy(id);
          stopIfAborting(id);
          save(id, { stage: "building", progress: null });
          await json(recordOf(id), "POST", remotePath(move, "/build"), { json: {} });
        }
        stopIfAborting(id);
        save(id, { stage: "switching" });
        await reachable(id);
        stopIfAborting(id);
        save(id, { commitSent: true, switchedAt: now().toISOString() });
        await json(recordOf(id), "POST", remotePath(move, "/commit"), { json: {} });
      }
    } catch (error) {
      if (error instanceof Unreachable) throw error;
      if (error instanceof Aborted) return abort(id, error.why, "cancelled");
      return abort(id, messageOf(error), "failed");
    }
    await arrive(id);
  }

  async function archiveAll(id: string): Promise<void> {
    const running = store.boards.all().filter((b) => b.archivedAt === null);
    // Kept before each goes off, so a stop in between still turns it back on.
    save(id, { archived: running.map((b) => b.id) });
    const to = dataOf(recordOf(id)).address ?? dataOf(recordOf(id)).to;
    const done: string[] = [];
    try {
      for (const board of running) {
        // One may have started since the checks: it would be stopped half done, as its boards go read-only.
        if (store.projectMoves.open().length > 0) {
          throw new AppError("CONFLICT", "A project is being moved. Wait for that move to end, then move the server.");
        }
        if (host.bringing?.underWay()) throw new AppError("CONFLICT", BRINGING);
        await host.moving.leave(board.id, { to });
        done.push(board.id);
      }
    } catch (error) {
      save(id, { archived: done });
      throw error;
    }
  }

  /** After the commit: waits for the new Cortex to run on the copy, then confirms it and re-points the machines. */
  async function arrive(id: string): Promise<void> {
    let move = recordOf(id);
    const data = dataOf(move);
    if (!data.confirmed) {
      save(id, { stage: "switching" });
      let status: ServerMoveReceiverStatus;
      try {
        status = await receiverStatus(move, true);
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        // A confirm whose answer was lost may have turned the new one on: both would run. It waits for it instead.
        if (data.confirmSent || Date.parse(data.switchedAt!) + SERVER_MOVE_ARRIVE_MS > now().getTime()) throw error;
        // It never came up on the copy: nothing was re-pointed, so the server runs here again.
        await turnBackOn(id);
        return fail(
          id,
          "The new Cortex didn't start on the copy within five minutes. The server runs here again, as it was",
        );
      }
      if (status.state === "switching" || status.state === "built") {
        if (Date.parse(data.switchedAt!) + SERVER_MOVE_ARRIVE_MS > now().getTime()) {
          throw new Unreachable("The new Cortex is starting on the copy");
        }
        await turnBackOn(id);
        return fail(
          id,
          "The new Cortex didn't start on the copy within five minutes. The server runs here again, as it was",
        );
      }
      if (status.state === "cancelled" || status.state === "rolled-back") {
        await turnBackOn(id);
        return fail(
          id,
          `The new Cortex ended the move: ${status.why ?? "no reason given"}. The server runs here again`,
        );
      }
      save(id, { stage: "confirming", setupLink: status.setupLink, confirmSent: true });
      const returnKey = randomBytes(32).toString("base64url");
      move = recordOf(id);
      store.write(() => store.serverMoves.put({ ...move, returnKeyHash: keyHashOf(returnKey) }));
      const own = deps.ownMachine();
      // A refusal is tried again like silence: the new host may have saved that it runs before it refused, and a
      // confirm again is answered as one. Until it answers, the owner can take the server back (`takeBack`).
      await json(recordOf(id), "POST", remotePath(move, "/confirm"), {
        json: { returnKey, fromMachine: own, fromStops: deps.stopsAfterMove },
        direct: true,
      }).catch((error: unknown) => {
        if (error instanceof Unreachable) throw error;
        throw new Unreachable(`The new Cortex refused the confirm: ${messageOf(error)}`);
      });
      for (const boardId of dataOf(recordOf(id)).archived ?? []) host.moving.left(boardId, data.address!);
      save(id, { confirmed: true });
      logInfo(log, "server-moves", `the server is at ${data.address} now`);
    }
    // This Cortex's own runner follows only once the owner says the move is done: until then it is the way back. So does
    // the new Cortex's machine's, when only it reaches that Cortex: verify and Roll back go through it.
    const own = deps.ownMachine();
    const current = dataOf(recordOf(id));
    const stays = viaRunner(current) ? current.machineId : null;
    const moved = await repointMachines(host, current.address!, {
      only: (machine) => machine.id !== own?.id && machine.id !== stays,
    });
    const address = dataOf(recordOf(id)).address!;
    save(id, {
      stage: "verifying",
      // It arrived: a retry's "trying again" from on the way is over, before verify's own read says anything.
      error: null,
      runners: moved.map((m) => ({ ...m, connected: false })),
      // A machine that didn't take the new address joins it as any machine does.
      connectCommand: moved.some((m) => m.state !== "moved") ? connectCommandFor(address) : null,
      progress: null,
    });
    await verify(id);
  }

  /** The finished move the server left by, in its week, while it runs elsewhere: no board here is open. */
  function movedAway(): ServerMoveRecord | null {
    const done = store.serverMoves.all("from").find((m) => dataOf(m).stage === "done");
    if (!done) return null;
    const { keptUntil } = dataOf(done);
    if (keptUntil && Date.parse(keptUntil) <= now().getTime()) return null;
    const boards = store.boards.all();
    return boards.length > 0 && boards.every((b) => b.archivedAt !== null) ? done : null;
  }

  async function verify(id: string): Promise<void> {
    const move = recordOf(id);
    if (dataOf(move).stage !== "verifying") return;
    try {
      const status = await receiverStatus(move, true);
      const connected = new Map(status.runners.map((r) => [r.id, r.connected]));
      const runners = dataOf(move).runners.map((r) => ({ ...r, connected: connected.get(r.id) ?? false }));
      save(id, { runners, ownerSignedIn: status.ownerSignedIn, setupLink: status.setupLink, error: null });
    } catch (error) {
      save(id, { error: `The new Cortex doesn't answer now: ${messageOf(error)}` });
    }
  }

  /**
   * The owner cancels after the commit: only once the new Cortex has had its time to start and doesn't answer, and never
   * once it confirmed. Until then the move carries on by itself; after that the owner chooses to run the server here
   * again, knowing the new one may still come up on its copy.
   */
  async function takeBack(id: string): Promise<ServerMoveView> {
    if (takingBack.has(id)) throw new AppError("CONFLICT", "The move is being cancelled already");
    takingBack.add(id);
    try {
      clearTimeout(timers.get(id));
      timers.delete(id);
      // An attempt under way may be confirming the new host right now: what it ends with decides.
      await driving.get(id);
      const move = recordOf(id);
      const data = dataOf(move);
      if (isServerMoveOver(data.stage)) return viewOf(move);
      // A roll back the owner asked for retries while the new Cortex doesn't answer: it ends here once the owner says so.
      const rollingBack = data.stage === "rolling-back";
      if (data.confirmed && !rollingBack) {
        throw new AppError("CONFLICT", "The server runs at the new address now: roll back instead");
      }
      if (!rollingBack && Date.parse(data.switchedAt!) + SERVER_MOVE_ARRIVE_MS > now().getTime()) {
        throw new AppError(
          "CONFLICT",
          "The new Cortex is switching to the copy: give it five minutes, then roll back once it has, or cancel if it hasn't",
        );
      }
      let status: ServerMoveReceiverStatus | null;
      try {
        status = await receiverStatus(move, true);
      } catch (error) {
        if (!(error instanceof Unreachable) && !(rollingBack && forgotMove(error))) throw error;
        status = null;
      }
      if (rollingBack && status) {
        throw new AppError("CONFLICT", "The new Cortex answers again: the roll back carries on");
      }
      if (status?.state === "arrived" || status?.state === "on") {
        throw new AppError(
          "CONFLICT",
          "The new Cortex answers on the copy now: the move carries on, then roll back if you want",
        );
      }
      await turnBackOn(id);
      if (rollingBack) store.write(() => store.serverMoves.put({ ...recordOf(id), returnKeyHash: null }));
      fail(
        id,
        rollingBack
          ? `You ended the roll back while the new Cortex at ${data.address} didn't answer. It ran the boards there: ` +
              "stop it there, as this one is the server now"
          : status
            ? "You cancelled the move: the server runs here again"
            : data.confirmSent
              ? `You took the server back here while the new Cortex at ${data.address} didn't answer. It may have been told to run the boards there already: stop it there, as this one is the server now`
              : `You took the server back here while the new Cortex at ${data.address} didn't answer. If it comes up on its copy, stop it there: this one is the server now`,
      );
      return viewOf(recordOf(id));
    } finally {
      takingBack.delete(id);
      // It answered on the copy, or the owner was refused: the move goes on.
      const stage = store.serverMoves.get(id) ? dataOf(recordOf(id)).stage : null;
      if (stage && !isServerMoveOver(stage) && !driving.has(id)) void drive(id);
    }
  }

  async function rollBack(id: string): Promise<void> {
    const move = recordOf(id);
    try {
      await json(move, "POST", remotePath(move, "/rollback"), { json: {}, direct: true });
    } catch (error) {
      if (error instanceof Unreachable) throw error;
      // Kept rolling back, retried, until the owner ends it here (`takeBack`).
      if (forgotMove(error)) throw new Unreachable(`The new Cortex no longer knows this move: ${messageOf(error)}`);
      // Going on there would lose a revoke made here meanwhile: it tries again until the new Cortex lets it.
      if (dataOf(recordOf(id)).revokedHere) {
        throw new Unreachable(
          `The new Cortex can't roll back now (${messageOf(error)}), and a device was revoked here meanwhile, which it doesn't have`,
        );
      }
      // It refused, say for work under way there: the move stays as it was, and the owner deals with that.
      save(id, { stage: "verifying", error: `The new Cortex can't roll back now: ${messageOf(error)}` });
      return;
    }
    await turnBackOn(id);
    store.write(() => store.serverMoves.put({ ...recordOf(id), returnKeyHash: null }));
    save(id, { stage: "rolled-back", error: null, runners: [] });
    // The copy it sent is of no more use: the server runs here, on its own data.
    dropCopy(id);
    logInfo(log, "server-moves", "rolled back: the server runs here again");
  }

  /**
   * Removes the copy a move sent (`out`), once it is of no more use. One that can't be removed is logged and left for
   * the next sweep: nothing runs on it, so it holds up neither the move nor the server starting.
   */
  function dropCopy(id: string): void {
    const out = join(serverMoveDir(config.homeDir, id), "out");
    if (!existsSync(out)) return;
    try {
      rmSync(out, { recursive: true, force: true });
    } catch (error) {
      log.warn(`[server-moves] couldn't remove the copy sent, ${out}: ${messageOf(error)}. Tried again later`);
    }
  }

  function drive(id: string): Promise<void> {
    const going = driving.get(id);
    if (going) return going;
    if (takingBack.has(id)) return Promise.resolve();
    clearTimeout(timers.get(id));
    timers.delete(id);
    const run = step(id)
      .then(() => void attempts.delete(id))
      .catch((error: unknown) => {
        // Ended while the step ran: the owner took the server back, say. Nothing to try again.
        if (closed || !store.serverMoves.get(id) || isServerMoveOver(dataOf(recordOf(id)).stage)) return;
        // Cancelled while the step ran, before the switch: it ends now rather than at the next try.
        const { aborting, commitSent } = dataOf(recordOf(id));
        if (aborting && !commitSent) {
          return abort(id, aborting, "cancelled").catch((failure: unknown) => fail(id, messageOf(failure)));
        }
        if (error instanceof Unreachable) {
          const tries = attempts.get(id) ?? 0;
          attempts.set(id, tries + 1);
          const stage = dataOf(recordOf(id)).stage;
          save(id, {
            stage: stage === "rolling-back" ? stage : "waiting",
            error: `${error.message}. Trying again.`,
          });
          const timer = setTimeout(() => void drive(id), retryMs[Math.min(tries, retryMs.length - 1)]).unref();
          timers.set(id, timer);
          return;
        }
        fail(id, messageOf(error));
      })
      .finally(() => driving.delete(id));
    driving.set(id, run);
    return run;
  }

  // --- The machines it can go to ---

  async function hostInfo(machine: ServerMachineRecord): Promise<ServerMoveHostInfo | null> {
    try {
      const res = await requestMachine(host, machine, FLEET_SERVER_MOVE_PATH, {}, 10_000);
      if (!res.ok) return null;
      return ServerMoveHostInfo.parse(await res.json());
    } catch {
      return null;
    }
  }

  async function machineChoices(): Promise<ServerMoveMachine[]> {
    const own = deps.ownMachine();
    return Promise.all(
      machinesOf(host)
        .filter((machine) => machine.id !== own?.id)
        .map(async (machine): Promise<ServerMoveMachine> => {
          const connected = deviceOfMachine(machine) !== null;
          const info = connected ? await hostInfo(machine) : null;
          const why = !connected
            ? `${machine.name} doesn't connect by itself: join it with a code first`
            : !info
              ? `${machine.name} isn't connected, or its version can't host the server: update it`
              : cantHost(info, false);
          return { id: machine.id, name: machine.name, connected: info !== null, host: info, why };
        }),
    );
  }

  function arrivedView(): ArrivedServerView | null {
    const move = store.serverMoves.all("to").find((m) => m.state === "on");
    if (!move) return null;
    const data = move.data as unknown as ReceiverData;
    const at = data.confirmedAt ?? move.updatedAt;
    const until = new Date(Date.parse(at) + SERVER_MOVE_KEEP_MS);
    const within = until.getTime() > now().getTime();
    return {
      moveId: move.id,
      from: data.from,
      machine: data.fromStops ? (data.fromMachine?.name ?? null) : null,
      at,
      keptUntil: until.toISOString(),
      canMoveBack: within,
      canDeleteOld: !within && !data.oldDeleted && Boolean(data.fromStops && data.fromMachine),
      oldDeleted: data.oldDeleted === true,
    };
  }

  function movedToView(): CurrentServerMove["movedTo"] {
    const done = store.serverMoves.all("from").find((m) => dataOf(m).stage === "done");
    if (!done) return null;
    const data = dataOf(done);
    return { address: data.address ?? data.to, at: done.updatedAt, until: data.keptUntil ?? done.updatedAt };
  }

  function nextVerify(): void {
    if (verifyTimer || closed) return;
    verifyTimer = setTimeout(() => {
      verifyTimer = null;
      const move = store.serverMoves.all("from").find((m) => dataOf(m).stage === "verifying");
      if (move) void verify(move.id);
    }, verifyEveryMs).unref();
  }

  /** A move still waiting for its owner to allow it in the new Cortex, until that runs out (as `underway`). */
  const waitingMoves = (): ServerMoveRecord[] =>
    store.serverMoves
      .all("from")
      .filter((m) => dataOf(m).stage === "allowing" && Date.parse(m.createdAt) + ALLOW_MS > now().getTime());

  /** Why a start can't go ahead now; checked on the way in, and again just before it is written. */
  function startBlock(replace: string | null): void {
    const going = underway();
    if (going && dataOf(going).stage !== "allowing") {
      throw new AppError("CONFLICT", "The server is being moved already. Wait for that move to end.");
    }
    // Of two windows that both read "no move", one wins: the other names the move it replaces, or is refused.
    if (waitingMoves().some((m) => m.id !== replace)) {
      throw new AppError(
        "CONFLICT",
        "A move is already waiting for its owner to allow it. Cancel it before starting another.",
      );
    }
  }

  // A start awaits the new Cortex's hello: a second one meanwhile is refused, so two can't both pass the checks.
  let starting = false;

  async function begin(target: ServerMoveTarget, own: string, replace: string | null): Promise<StartedServerMove> {
    if (starting) throw new AppError("CONFLICT", "A move is being started already. Wait for it.");
    starting = true;
    try {
      return await beginOnce(target, own, replace);
    } finally {
      starting = false;
    }
  }

  async function beginOnce(target: ServerMoveTarget, own: string, replace: string | null): Promise<StartedServerMove> {
    startBlock(replace);
    const found = refusals();
    if (found.length > 0) {
      throw new AppError("CONFLICT", found.map((r) => `${r.message} ${r.items.join("; ")}`).join(" "), {
        refusals: found,
      });
    }
    const id = newServerMoveId();
    const at = now().toISOString();
    const base: SenderData = {
      stage: "checking",
      targetKind: target.kind,
      to: "",
      address: null,
      error: null,
      refusals: [],
      progress: null,
      runners: [],
      ownerSignedIn: false,
    };
    let data: SenderData;
    let allowUrl: string | null = null;
    if (target.kind === "machine") {
      const machine = machineOf(target.machineId);
      if (target.signIn.kind === "local") {
        throw new AppError(
          "VALIDATION",
          "The new host can't sign in with local: choose Tailscale, a passkey or OpenID Connect",
        );
      }
      // https, or http at this computer's own address, which only tests and a Move back have.
      const address = moveOrigin(target.signIn.publicUrl);
      if (!address) throw new AppError("VALIDATION", "The new Cortex's address has to start with https://");
      data = {
        ...base,
        stage: "starting",
        to: machine.name,
        machineId: machine.id,
        signIn: { ...target.signIn, oidc: null, workos: null },
        address,
        key: randomBytes(32).toString("base64url"),
      };
    } else if (target.kind === "address") {
      const address = moveOrigin(target.url);
      if (!address) throw new AppError("VALIDATION", "That isn't an address: it starts with https://");
      const res = await doFetch(`${address}${SERVER_MOVE_HELLO_PATH}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      }).catch((error: unknown) => {
        throw new AppError("CONFLICT", `Nothing answers at ${address}: ${messageOf(error)}`);
      });
      const parsed = ServerMoveHello.safeParse(await res.json().catch(() => null));
      if (!res.ok || !parsed.success) {
        throw new AppError(
          "CONFLICT",
          `${address} doesn't answer as a Cortex that takes a server move: update it, or check the address`,
        );
      }
      checkHello(parsed.data);
      const secret = randomBytes(32).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      data = { ...base, stage: "allowing", to: address, address, secret, state };
      const query = new URLSearchParams({ challenge: challengeOf(secret), state, from: own });
      allowUrl = `${address}${SERVER_MOVE_ALLOW_PATH}?${query.toString()}`;
    } else {
      data = await backTarget(base);
    }
    const move: ServerMoveRecord = {
      id,
      side: "from",
      state: data.stage,
      keyHash: null,
      returnKeyHash: null,
      data: data as unknown as Record<string, unknown>,
      createdAt: at,
      updatedAt: at,
    };
    // The target answered: only now does a move it replaces end, in the same write that adds this one.
    startBlock(replace);
    store.write(() => {
      for (const asked of store.serverMoves.all("from").filter((m) => dataOf(m).stage === "allowing")) {
        const ended = { ...dataOf(asked), stage: "cancelled" as const, secret: undefined, state: undefined };
        store.serverMoves.put({
          ...asked,
          state: ended.stage,
          data: ended,
          updatedAt: at,
        });
      }
      store.serverMoves.put(move);
    });
    if (target.kind === "machine") providerSecrets.set(id, { oidc: target.signIn.oidc, workos: target.signIn.workos });
    logInfo(log, "server-moves", `moving the server to ${data.to}`);
    if (data.stage !== "allowing") void drive(id);
    return { move: viewOf(recordOf(id)), allowUrl };
  }

  /** Move back: to the machine the old copy is on, or to the old Cortex that still runs, with the return key. */
  async function backTarget(base: SenderData): Promise<SenderData> {
    const arrived = arrivedView();
    const move = arrived ? store.serverMoves.get(arrived.moveId) : null;
    if (!arrived || !move || !arrived.canMoveBack) throw new AppError("CONFLICT", "There is nothing to move back to");
    const data = move.data as unknown as ReceiverData;
    const [first] = host.readable();
    const secret = first?.ctx.services.serverSecrets.get(RETURN_KEY_SECRET);
    if (secret?.state !== "ok") throw new AppError("CONFLICT", "The key that moves the server back is gone");
    const key = secret.value;
    if (data.fromStops && data.fromMachine) {
      const machine = machineOf(data.fromMachine.id);
      return {
        ...base,
        stage: "starting",
        targetKind: "machine",
        to: machine.name,
        machineId: machine.id,
        // The machine's runner keeps the sign-in that Cortex had there, which the request's doesn't replace; with none,
        // it was that computer's own, where loopback is the owner (ADR 0041). Only a kept one answers at an https
        // address of its own, which the calls go to after the switch; otherwise only the runner reaches it.
        signIn: { kind: "local", publicUrl: data.from, ownerEmail: "", oidc: null, workos: null },
        viaRunner: !data.from.startsWith("https://"),
        address: data.from,
        key,
        backFrom: move.id,
      };
    }
    const res = await doFetch(`${data.from}${SERVER_MOVE_BACK_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from: ownAddress() }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) => {
      throw new AppError("CONFLICT", `The old Cortex at ${data.from} doesn't answer: ${messageOf(error)}`);
    });
    if (!res.ok) throw new AppError("CONFLICT", `The old Cortex won't take the server back: ${await errorText(res)}`);
    const { moveId } = (await res.json()) as { moveId: string };
    return { ...base, targetKind: "back", to: data.from, address: data.from, key, remoteId: moveId, backFrom: move.id };
  }

  const sender: ServerMoveSender = {
    async preview() {
      const devices = store.devices.list().length;
      let tasks = 0;
      let images = 0;
      for (const { id } of host.readable()) {
        const db = host.moving.contextOf(id)?.db;
        if (!db) continue;
        tasks += (db.prepare("SELECT count(*) AS n FROM tasks WHERE deleted_at IS NULL").get() as { n: number }).n;
        images += (db.prepare("SELECT count(*) AS n FROM task_attachments").get() as { n: number }).n;
      }
      const arrived = arrivedView();
      return {
        signIn: config.signIn?.provider.kind ?? "none",
        onThisComputer: deps.ownMachine() !== null || config.signIn?.provider.kind === "local",
        refusals: refusals(),
        counts: {
          boards: store.boards.all().length,
          tasks,
          devices,
          machines: machinesOf(host).length,
          images,
        },
        machines: await machineChoices(),
        back: arrived?.canMoveBack
          ? { address: arrived.from, until: arrived.keptUntil, machine: arrived.machine }
          : null,
      };
    },

    start: (target, own, replace) => begin(target, own, replace),

    async allowed({ state, code, error }) {
      const move = store.serverMoves
        .all("from")
        .find((m) => dataOf(m).stage === "allowing" && dataOf(m).state === state);
      if (!move || !state) return null;
      const data = dataOf(move);
      if (error || !code) {
        save(move.id, { stage: "cancelled", secret: undefined, state: undefined });
        return viewOf(recordOf(move.id));
      }
      if (Date.parse(move.createdAt) + ALLOW_MS <= now().getTime()) {
        fail(move.id, "The yes came after the ten minutes it had. Start again.");
        return viewOf(recordOf(move.id));
      }
      // The exchange is awaited: a start that replaced this move may have ended it meanwhile. Only a move still asked
      // the same question moves on, or fails, so nothing written over a cancelled one brings it back.
      const stillAsked = () => {
        const latest = dataOf(recordOf(move.id));
        return latest.stage === "allowing" && latest.state === state;
      };
      let res: Response;
      try {
        res = await doFetch(`${data.address}${SERVER_MOVE_KEY_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, secret: data.secret }),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
      } catch (cause) {
        if (stillAsked()) fail(move.id, `The new Cortex doesn't answer: ${messageOf(cause)}`);
        return viewOf(recordOf(move.id));
      }
      const key = ServerMoveKey.safeParse(await res.json().catch(() => null));
      if (!stillAsked()) return viewOf(recordOf(move.id));
      if (!res.ok || !key.success) {
        fail(move.id, "The new Cortex didn't give a key for the move. Start again.");
        return viewOf(recordOf(move.id));
      }
      save(move.id, {
        stage: "checking",
        key: key.data.key,
        remoteId: key.data.moveId,
        secret: undefined,
        state: undefined,
      });
      void drive(move.id);
      return viewOf(recordOf(move.id));
    },

    current() {
      const shown = store.serverMoves.all("from").find((m) => !dataOf(m).dismissed);
      if (shown && dataOf(shown).stage === "verifying") nextVerify();
      return {
        move: shown ? viewOf(shown) : null,
        arrived: arrivedView(),
        movedTo: movedToView(),
      };
    },

    leaving() {
      const move = underway();
      return Boolean(move && dataOf(move).stage !== "allowing");
    },

    revokedHere() {
      const move = underway();
      if (move && dataOf(move).stage === "rolling-back") save(move.id, { revokedHere: true });
    },

    goingTo() {
      const move = underway();
      if (move && dataOf(move).stage !== "allowing") {
        const data = dataOf(move);
        return { address: data.address ?? data.to, done: false, rollingBack: data.stage === "rolling-back" };
      }
      const done = movedAway();
      return done ? { address: dataOf(done).address!, done: true, rollingBack: false } : null;
    },

    retry(id) {
      const move = recordOf(id);
      const stage = dataOf(move).stage;
      if (stage !== "waiting" && stage !== "rolling-back") return viewOf(move);
      attempts.delete(id);
      void drive(id);
      return viewOf(recordOf(id));
    },

    async cancel(id) {
      const move = recordOf(id);
      const data = dataOf(move);
      if (isServerMoveOver(data.stage)) return viewOf(move);
      if (data.commitSent) return takeBack(id);
      if (data.stage === "allowing") {
        save(id, { stage: "cancelled", secret: undefined, state: undefined });
        return viewOf(recordOf(id));
      }
      save(id, { aborting: "You cancelled the move" });
      if (!driving.has(id)) await drive(id);
      else await driving.get(id);
      return viewOf(recordOf(id));
    },

    async finish(id) {
      const move = recordOf(id);
      const data = dataOf(move);
      if (data.stage === "done") return viewOf(move);
      if (data.stage !== "verifying") throw new AppError("CONFLICT", "The move isn't ready to finish");
      const keptUntil = new Date(now().getTime() + SERVER_MOVE_KEEP_MS).toISOString();
      save(id, { stage: "done", keptUntil, error: null });
      dropCopy(id);
      // This Cortex's own runner, and the new Cortex's machine's when it was the only way there, follow now.
      const own = deps.ownMachine();
      const stayed = viaRunner(data) ? data.machineId : null;
      if (own || stayed) {
        await repointMachines(host, data.address!, {
          only: (machine) => machine.id === own?.id || machine.id === stayed,
        });
      }
      logInfo(
        log,
        "server-moves",
        `the move to ${data.address} is done; this copy stays, read-only, until ${keptUntil}`,
      );
      if (deps.stopsAfterMove) setTimeout(() => deps.stopHere(data.address!), 500).unref();
      return viewOf(recordOf(id));
    },

    async rollback(id) {
      const data = dataOf(recordOf(id));
      if (data.stage === "rolled-back") return viewOf(recordOf(id));
      if (data.stage !== "verifying" && data.stage !== "waiting") {
        throw new AppError("CONFLICT", "Only a move that switched can be rolled back");
      }
      if (!data.confirmed) throw new AppError("CONFLICT", "The move isn't confirmed yet: wait, or cancel it");
      save(id, { stage: "rolling-back", error: null });
      await drive(id);
      return viewOf(recordOf(id));
    },

    dismiss(id) {
      const move = recordOf(id);
      if (!isServerMoveOver(dataOf(move).stage)) throw new AppError("CONFLICT", "The move isn't over");
      save(id, { dismissed: true });
    },

    async deleteOld(moveId) {
      const arrived = arrivedView();
      if (!arrived || arrived.moveId !== moveId || !arrived.canDeleteOld) {
        throw new AppError("CONFLICT", "The old copy can be deleted once its week is over");
      }
      const move = store.serverMoves.get(moveId)!;
      const data = move.data as unknown as ReceiverData;
      const machine = machineOf(data.fromMachine!.id);
      const res = await requestMachine(host, machine, `${FLEET_SERVER_MOVE_PATH}/old`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ moveId }),
      });
      if (!res.ok) throw new AppError("CONFLICT", `${machine.name} didn't delete it: ${await errorText(res)}`);
      deps.oldDeleted(moveId);
    },

    resume() {
      for (const move of store.serverMoves.all("from")) {
        const stage = dataOf(move).stage;
        // A move that ended keeps no copy to send: one a stop left behind goes now, or at a sweep.
        if (isServerMoveOver(stage)) dropCopy(move.id);
        if (isServerMoveOver(stage) || stage === "allowing" || stage === "verifying") continue;
        void drive(move.id);
      }
    },

    sendingOn: () => movedAway() !== null,

    async sweep() {
      for (const move of store.serverMoves.all("from")) if (isServerMoveOver(dataOf(move).stage)) dropCopy(move.id);
      const done = movedAway();
      if (!done) return;
      const data = dataOf(done);
      // A machine that was off during the move and came back here: told where the server is now.
      const told = new Set(data.runners.filter((r) => r.state === "moved").map((r) => r.id));
      const left = machinesOf(host).filter((m) => !told.has(m.id));
      if (left.length === 0) return;
      const moved = await repointMachines(host, data.address!, { only: (m) => left.some((l) => l.id === m.id) });
      const now2 = moved.filter((m) => m.state === "moved");
      if (now2.length === 0) return;
      const runners = data.runners.map((r) =>
        now2.some((m) => m.id === r.id) ? { ...r, state: "moved" as const, why: null } : r,
      );
      save(done.id, { runners });
    },

    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      if (verifyTimer) clearTimeout(verifyTimer);
    },
  };
  return sender;
}

/**
 * Why a machine can't take the server: its own answer, or the copy a server left on it when it moved away, which only
 * that server's Move back goes onto.
 */
export const cantHost = (info: ServerMoveHostInfo, back: boolean): string | null =>
  info.why ??
  (!back && info.dataDir === "moved-away"
    ? "It keeps the copy of a server that moved away from it, for a week: move that one back, or delete the copy once its week is over"
    : null);

/** The connect command for a machine that didn't follow, as the Fleet's Add machine shows it. */
export const connectCommandFor = (address: string): string =>
  `${SERVER_LAUNCHER_NAME} connect ${address} <code from Add machine>`;
