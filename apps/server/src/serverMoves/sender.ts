import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  FLEET_SERVER_MOVE_PATH,
  SERVER_LAUNCHER_NAME,
  SERVER_MOVE_ALLOW_PATH,
  SERVER_MOVE_ARRIVE_MS,
  SERVER_MOVE_BACK_PATH,
  SERVER_MOVE_HELLO_PATH,
  SERVER_MOVE_HOLD_MS,
  SERVER_MOVE_KEEP_MS,
  SERVER_MOVE_KEY_PATH,
  SERVER_MOVE_PART_BYTES,
  ServerMoveHello,
  ServerMoveHostInfo,
  ServerMoveKey,
  ServerMoveMissing,
  isServerMoveOver,
  type ArrivedServerView,
  type BoardMoveRefusal,
  type CurrentServerMove,
  type ServerMoveHostRequest,
  type ServerMoveImages,
  type ServerMoveManifest,
  type ServerMoveMachine,
  type ServerMovePreview,
  type ServerMoveProgress,
  type ServerMoveSecrets,
  type ServerMoveSignIn,
  type ServerMoveStage,
  type ServerMoveTarget,
  type ServerMoveReceiverStatus,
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
import type { SecretsService } from "../services/access/secrets.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { sendAtOnce, type AtOnce } from "./atOnce.ts";
import { moveRefusals, refusalText } from "./checks.ts";
import { publicOrigin } from "../signInConfig.ts";
import { RETURN_KEY_SECRET, keyHashOf, moveOrigin, newServerMoveId } from "./receiver.ts";
import { isLocked, receiverDataOf, senderDataOf, type SenderData } from "./journal.ts";
import { deviceOfMachine, machinesOf, repointMachines, requestMachine } from "./runners.ts";
import { Unreachable, createNewCortexCalls, forgotMove, viaRunner } from "./senderCalls.ts";
import {
  checkSize,
  listImages,
  makeSnapshot,
  partLength,
  readPart,
  serverMoveDir,
  sourceOf,
  type Content,
  type SnapshotBoard,
} from "./snapshot.ts";

// The old Cortex's side of a server move (ADR 0043, docs/features/server-moves.md). It makes every call: to a Cortex
// the owner installed, at its address, or to the one a joined machine's runner starts for the move, over that runner's
// connection. Every step can be taken again after a lost answer or a restart.

/** The owner cancelled the move while a step was under way. */
class Aborted extends Error {
  constructor(readonly why: string) {
    super(why);
  }
}

/** Something started here as the boards were about to go off: none did, and the move goes on hold. */
class Held extends Error {
  constructor(readonly refusals: BoardMoveRefusal[]) {
    super(refusalText(refusals));
  }
}

/** A board was made while the others waited to go off: it goes with them. */
class MoreBoards extends Error {}

/** A project's or tasks' move between boards under way: it would be stopped half done. */
const MOVING = "A project or tasks are being moved to another board. Wait for that move to end.";
/** A bring or import under way: the copy would miss its boards, and an undo here would leave them there. */
const BRINGING = "Boards are being brought in. Wait for that to end.";
const ALLOW_MS = 10 * 60_000;
/** Where a move ends: nothing is sent to the new Cortex with its key after these. */
const ENDED = new Set<ServerMoveStage>(["failed", "cancelled", "rolled-back", "done"]);
const TRIES = 3;
/** While people and agents work here: little on its way, as the calls to a joined machine wait behind it on a slow line. */
const IMAGES_AT_ONCE: AtOnce = { parts: 8, bytes: SERVER_MOVE_PART_BYTES / 4 };
/** Once the boards are read-only: the line is the move's. */
const REST_AT_ONCE: AtOnce = { parts: 8, bytes: 4 * SERVER_MOVE_PART_BYTES };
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
  /** Throws why a move can't start now. `start` checks it again. */
  checkStart(replace: string | null): void;
  /** The new Cortex's answer, as the owner's browser brings it back. Starts the move on a yes. */
  allowed(answer: { state?: string; code?: string; error?: string }): Promise<ServerMoveView | null>;
  current(): CurrentServerMove;
  /** A move away is under way, before the owner finishes or rolls it back. Its images may still go, with the boards open. */
  underWay(): boolean;
  /** A move away has every board here archived, before the owner finishes or rolls it back. */
  leaving(): boolean;
  /**
   * Where the server is moving to once its boards are archived for it, or moved to within the week while they all are;
   * null otherwise. `rollingBack` while the owner has asked for it back here.
   */
  goingTo(): { address: string; done: boolean; rollingBack: boolean } | null;
  /** A revoke here while rolling back: kept on the move (`SenderData.revokedHere`). */
  revokedHere(): void;
  retry(id: string): ServerMoveView;
  cancel(id: string): Promise<ServerMoveView>;
  /** The owner checked the new host: the move is done, and the old copy stays for a week. */
  finish(id: string): Promise<ServerMoveView>;
  /** Throws why a move can't be finished now, or rolled back. Both check it again themselves. */
  checkFinish(id: string): void;
  checkRollback(id: string): void;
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
  /** What of a move's files is on its way now, which a cancel stops at once. */
  const sending = new Map<string, AbortController>();
  /** How far the part under way is. Not kept: after a restart the new Cortex says again what it misses. */
  const progressOf = new Map<string, ServerMoveProgress>();
  /** Moves the owner is taking back: no attempt starts on them meanwhile, or it could confirm the new host. */
  const takingBack = new Set<string>();
  let verifyTimer: NodeJS.Timeout | null = null;
  let closed = false;

  const dataOf = senderDataOf;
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
      progress: progressOf.get(move.id) ?? null,
      readOnly: isLocked(data),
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

  const { machineOf, errorText, json, remotePath, hello, checkHello, receiverStatus } = createNewCortexCalls({
    host,
    fetch: doFetch,
  });

  // --- Checks ---

  /** What stands in the way of the server leaving now: work on any board, here or on a machine, a project's move. */
  function refusals(): BoardMoveRefusal[] {
    // The boards go together, so what stands in the way of several is said once, with each board's name on its items.
    const found: BoardMoveRefusal[] = [];
    for (const { id, name, archived } of host.readable()) {
      const ctx = archived ? null : host.moving.contextOf(id);
      if (!ctx) continue;
      for (const refusal of moveRefusals(ctx)) {
        const items = refusal.items.map((item) => `${name}: ${item}`);
        const same = found.find(({ message }) => message === refusal.message);
        if (same) same.items.push(...items);
        else found.push({ ...refusal, items });
      }
    }
    return [...found, ...moveUnderWay()];
  }

  /** A project's or tasks' move between boards, or boards being brought in, under way. */
  function moveUnderWay(): BoardMoveRefusal[] {
    const found: BoardMoveRefusal[] = [];
    if (store.projectMoves.open().length > 0) found.push({ kind: "running", message: MOVING, items: [] });
    if (host.bringing?.underWay()) found.push({ kind: "running", message: BRINGING, items: [] });
    return found;
  }

  const refused = (found: BoardMoveRefusal[]) =>
    new AppError("CONFLICT", found.map((r) => `${r.message} ${r.items.join("; ")}`).join(" "), { refusals: found });

  const underway = (): ServerMoveRecord | undefined =>
    store.serverMoves.all("from").find((m) => {
      const stage = dataOf(m).stage;
      if (isServerMoveOver(stage)) return false;
      return stage !== "allowing" || Date.parse(m.createdAt) + ALLOW_MS > now().getTime();
    });

  /** The move under way once it archives the boards: what changes here from then on wouldn't reach the new host. */
  const goingAway = (): ServerMoveRecord | null => {
    const move = underway();
    return move && (isLocked(dataOf(move)) || dataOf(move).stage === "archiving") ? move : null;
  };

  // --- Driving it ---

  function fail(id: string, error: string, found: BoardMoveRefusal[] = []): void {
    save(id, { stage: "failed", error, refusals: found, secret: undefined, state: undefined, ending: undefined });
    log.warn(`[server-moves] the move failed: ${error}`);
  }

  /** Turns back on every board this move archived. The copy made of them is out of date from then on. */
  async function turnBackOn(id: string): Promise<void> {
    for (const boardId of dataOf(recordOf(id)).archived ?? []) await host.moving.stay(boardId);
    save(id, { archived: [], locked: false, manifest: undefined });
  }

  /**
   * Ends a move before the switch: the boards here run again, then the new Cortex drops the copy. In that order, as what
   * is on its way to a machine goes before the call that ends it there, and the new Cortex runs nothing before a commit.
   * One that a stop cut short ends as it began to, whatever it is ended for now.
   */
  async function abort(id: string, why: string, stage: "failed" | "cancelled"): Promise<void> {
    const move = recordOf(id);
    const data = dataOf(move);
    const ending = data.ending ?? { why, stage, locked: isLocked(data) };
    save(id, { ending });
    await turnBackOn(id);
    if (data.remoteId || data.targetKind === "machine") {
      const cancelThere = () => json(move, "POST", remotePath(move, "/cancel"), { json: { why: ending.why } });
      await cancelThere()
        .catch(async (error: unknown) => {
          // Its runner started again meanwhile, without the new Cortex: what came there goes only once that runs.
          if (!(error instanceof Unreachable) || !data.remoteId || data.targetKind !== "machine") throw error;
          await startOnMachine(id);
          await cancelThere();
        })
        .catch(() => undefined);
    }
    if (data.targetKind === "machine" && data.machineId) {
      await requestMachine(host, machineOf(data.machineId), FLEET_SERVER_MOVE_PATH, { method: "DELETE" }).catch(
        () => undefined,
      );
    }
    rmSync(serverMoveDir(config.homeDir, id), { recursive: true, force: true });
    if (ending.stage === "cancelled") save(id, { stage: "cancelled", error: null, refusals: [], ending: undefined });
    else
      fail(id, `${ending.why}. ${ending.locked ? "The server runs here again, as it was." : "Nothing changed here."}`);
  }

  function stopIfAborting(id: string): void {
    const why = dataOf(recordOf(id)).aborting;
    if (why) throw new Aborted(why);
  }

  /** Starts the new Cortex on the machine, unless `goesOn` says the move went another way while the machine was asked. */
  async function startOnMachine(id: string, goesOn = () => true): Promise<void> {
    const move = recordOf(id);
    const data = dataOf(move);
    const machine = machineOf(data.machineId);
    const info = await hostInfo(machine);
    if (!info) throw new Unreachable(`${machine.name} isn't connected`);
    if (!goesOn()) throw new Unreachable(`${machine.name} isn't started again, as the move goes on without this`);
    const why = cantHost(info, Boolean(data.backFrom));
    if (why) throw new AppError("CONFLICT", why);
    const kept = providerSecrets.get(id);
    const signIn = { ...data.signIn!, ...kept };
    // Once it started there, the machine keeps them for this move and starts it again without.
    if (!data.remoteId && ((signIn.kind === "oidc" && !signIn.oidc) || (signIn.kind === "workos" && !signIn.workos))) {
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
    const files = missing.files.map(([fileIndex, parts]): Outgoing => {
      const file = manifest.files[fileIndex]!;
      const source = sourceOf(config.homeDir, out, file);
      return { file, parts, path: `/files/${fileIndex}`, read: (index) => readPart(source, file, index) };
    });
    // Only what is still missing, which is what the boards are read-only for.
    const total = files.reduce((sum, { file, parts }) => sum + bytesOf(file, parts), 0);
    await sendFiles(id, files, REST_AT_ONCE, { done: 0, total: files.length, bytes: 0, totalBytes: total });
    await json(recordOf(id), "PUT", remotePath(move, "/secrets"), { json: secretsOf() });
  }

  /**
   * The images as they are now, sent while the boards still run. A head start only: the list made once the boards are
   * archived is the one that counts, so one that changes or goes meanwhile is left to that.
   */
  async function sendImages(id: string): Promise<void> {
    const images = await listImages(store.boards.all().map((record) => ({ folder: boardFolder(config, record) })));
    // Said before anything is sent, not once hours of images are there.
    checkSize(images);
    stopIfAborting(id);
    const move = recordOf(id);
    const list: ServerMoveImages = {
      files: images.map(({ bytes, sha256, parts }) => ({ bytes, sha256, parts })),
    };
    const missing = ServerMoveMissing.parse(await json(move, "POST", remotePath(move, "/images"), { json: list }));
    const files = missing.files.map(([fileIndex, parts]): Outgoing => {
      const file = images[fileIndex]!;
      const read = (index: number) => {
        try {
          return readPart(file.source, file, index);
        } catch {
          return null;
        }
      };
      return { file, parts, path: `/images/${fileIndex}`, read };
    });
    const all = images.reduce((sum, file) => sum + file.bytes, 0);
    const left = files.reduce((sum, { file, parts }) => sum + bytesOf(file, parts), 0);
    await sendFiles(id, files, IMAGES_AT_ONCE, {
      done: images.length - files.length,
      total: images.length,
      bytes: all - left,
      totalBytes: all,
    });
  }

  /** What is missing of one file: `read` gives a part, or null for one that isn't there to send any more. */
  interface Outgoing {
    file: Content;
    parts: readonly number[];
    path: string;
    read: (index: number) => Buffer<ArrayBuffer> | null;
  }
  const bytesOf = (file: Content, parts: readonly number[]) =>
    parts.reduce((sum, index) => sum + partLength(file, index), 0);

  /** Sends what is missing of `files`, several parts at once, counting on from `progress`. A cancel ends it at once. */
  async function sendFiles(
    id: string,
    files: readonly Outgoing[],
    limits: AtOnce,
    progress: ServerMoveProgress,
  ): Promise<void> {
    const stop = new AbortController();
    sending.set(id, stop);
    progressOf.set(id, progress);
    try {
      stopIfAborting(id);
      const move = recordOf(id);
      const parts = files.flatMap((outgoing) => {
        const left = { parts: outgoing.parts.length };
        return outgoing.parts.map((index) => ({ outgoing, index, left, bytes: partLength(outgoing.file, index) }));
      });
      await sendAtOnce(
        parts,
        async ({ outgoing, index, left, bytes }) => {
          const part = outgoing.read(index);
          if (part) await sendPart(move, `${outgoing.path}/${index}`, part, stop.signal);
          left.parts -= 1;
          progress.bytes += bytes;
          if (left.parts === 0) progress.done += 1;
        },
        limits,
        stop.signal,
      );
    } finally {
      // After a failure, what is still on its way is of no use.
      stop.abort();
      if (sending.get(id) === stop) sending.delete(id);
      progressOf.delete(id);
    }
  }

  async function sendPart(
    move: ServerMoveRecord,
    path: string,
    bytes: Buffer<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await json(move, "PUT", remotePath(move, path), { bytes, signal });
        return;
      } catch (error) {
        if (!(error instanceof Unreachable) || tries >= TRIES || signal.aborted) throw error;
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
    if (data.ending) return abort(id, data.ending.why, data.ending.stage);
    if (data.aborting && !data.commitSent) return abort(id, data.aborting, "cancelled");
    if (data.stage === "rolling-back") return rollBack(id);
    // Until the owner tries again (`retry`), cancels, or it has waited too long (`sweep`).
    if (data.stage === "on-hold") return;
    try {
      if (!data.commitSent) {
        if (data.targetKind === "machine" && !data.remoteId) {
          save(id, { stage: "starting" });
          await startOnMachine(id);
          move = save(id, { remoteId: id });
          data = dataOf(move);
        }
        save(id, { stage: "checking" });
        const { imagesFirst } = await reach(id);
        const status = await receiverStatus(recordOf(id));
        if (status.state === "cancelled") throw new AppError("CONFLICT", `The new Cortex cancelled it: ${status.why}`);
        if (!isLocked(dataOf(recordOf(id)))) {
          if (imagesFirst) {
            stopIfAborting(id);
            save(id, { stage: "images" });
            await sendImages(id);
          }
          stopIfAborting(id);
          try {
            const found = refusals();
            if (found.length > 0) throw new Held(found);
            await archiveAll(id);
          } catch (error) {
            if (!(error instanceof Held)) throw error;
            stopIfAborting(id);
            if (imagesFirst) return hold(id, error.refusals);
            await abort(id, "Something is at work here", "failed");
            save(id, { refusals: error.refusals, error: "The server can't move now. Nothing changed." });
            return;
          }
        }
        if (status.state === "allowed") {
          save(id, { stage: "copying" });
          await sendCopy(id);
          stopIfAborting(id);
          save(id, { stage: "building" });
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

  /** Every board at once, or none: work that started since the checks (`Held`) keeps them all open. */
  async function archiveAll(id: string): Promise<void> {
    // From here no board is made, turned on or changed as a device: `leaving`.
    const before = save(id, { stage: "archiving" });
    const to = dataOf(before).address ?? dataOf(before).to;
    for (;;) {
      const running = store.boards.all().filter((b) => b.archivedAt === null);
      const archived = running.map((b) => b.id);
      try {
        await host.moving.leaveAll(archived, { to }, () => {
          // One may have started since the checks: it would be stopped half done, as its boards go read-only.
          const moves = moveUnderWay();
          if (moves.length > 0) throw new Held(moves);
          // One that was being made as this waited its turn.
          if (store.boards.all().some((b) => b.archivedAt === null)) throw new MoreBoards();
          const move = recordOf(id);
          const data = { ...dataOf(move), archived, locked: true } satisfies SenderData;
          store.serverMoves.put({ ...move, data });
        });
        return;
      } catch (error) {
        if (error instanceof MoreBoards) continue;
        if (!(error instanceof AppError) || !(error.details as { refusals?: unknown } | undefined)?.refusals)
          throw error;
        // As the first check says it, with each board's name.
        throw new Held(refusals());
      }
    }
  }

  /** Everything was sent that can be while the boards run, and something at work here keeps them from going off. */
  function hold(id: string, found: BoardMoveRefusal[]): void {
    save(id, { stage: "on-hold", refusals: found, error: null, heldAt: now().toISOString() });
    logInfo(log, "server-moves", `the move is on hold: ${refusalText(found)}`);
  }

  /**
   * The new Cortex's hello. On a machine whose runner started again before the switch, it isn't running any more: it is
   * started again on what came so far.
   */
  async function reach(id: string, goesOn?: () => boolean): Promise<ServerMoveHello> {
    try {
      return await hello(recordOf(id));
    } catch (error) {
      if (!(error instanceof Unreachable) || dataOf(recordOf(id)).targetKind !== "machine") throw error;
      await startOnMachine(id, goesOn);
      return hello(recordOf(id));
    }
  }

  /** On hold until the owner says: one that is being ended isn't, though its stage still says so. */
  const isHeld = (data: SenderData) => data.stage === "on-hold" && !data.aborting && !data.ending;

  /** Keeps what a move on hold sent on the new Cortex, or ends the move when that let go of it, or after a day. */
  async function keepHeld(id: string): Promise<void> {
    const { heldAt } = dataOf(recordOf(id));
    let why: string | null = null;
    // Unless the owner tries again or cancels meanwhile: that goes on.
    const stillHeld = () => !closed && !driving.has(id) && isHeld(dataOf(recordOf(id)));
    if (Date.parse(heldAt!) + SERVER_MOVE_HOLD_MS <= now().getTime()) {
      why = "Something was still at work here after a day on hold";
    } else {
      try {
        await reach(id, stillHeld);
        await json(recordOf(id), "POST", remotePath(recordOf(id), "/wait"), { json: {} });
      } catch (error) {
        // Asked again at the next sweep.
        if (error instanceof Unreachable) return;
        why = messageOf(error);
      }
    }
    if (why === null || !stillHeld()) return;
    const run = abort(id, why, "failed").finally(() => driving.delete(id));
    driving.set(id, run);
    await run;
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
    const data = receiverDataOf(move);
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

  function finishBlock(data: SenderData): void {
    if (data.stage !== "verifying") throw new AppError("CONFLICT", "The move isn't ready to finish");
  }

  function rollbackBlock(data: SenderData): void {
    if (data.stage !== "verifying" && data.stage !== "waiting") {
      throw new AppError("CONFLICT", "Only a move that switched can be rolled back");
    }
    if (!data.confirmed) throw new AppError("CONFLICT", "The move isn't confirmed yet: wait, or cancel it");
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
    const id = newServerMoveId();
    const at = now().toISOString();
    const base: SenderData = {
      stage: "checking",
      targetKind: target.kind,
      to: "",
      address: null,
      error: null,
      refusals: [],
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
      // One that takes the images first waits for the work here to end once they are there; one from before can't.
      const found = parsed.data.imagesFirst ? [] : refusals();
      if (found.length > 0) throw refused(found);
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
    const data = receiverDataOf(move);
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
    checkStart: startBlock,
    checkFinish: (id) => finishBlock(dataOf(recordOf(id))),
    checkRollback: (id) => rollbackBlock(dataOf(recordOf(id))),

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

    underWay() {
      const move = underway();
      return Boolean(move && dataOf(move).stage !== "allowing");
    },

    leaving: () => goingAway() !== null,

    revokedHere() {
      const move = underway();
      if (move && dataOf(move).stage === "rolling-back") save(move.id, { revokedHere: true });
    },

    goingTo() {
      const move = goingAway();
      if (move) {
        const data = dataOf(move);
        return { address: data.address ?? data.to, done: false, rollingBack: data.stage === "rolling-back" };
      }
      const done = movedAway();
      return done ? { address: dataOf(done).address!, done: true, rollingBack: false } : null;
    },

    retry(id) {
      const move = recordOf(id);
      const stage = dataOf(move).stage;
      if (stage === "on-hold") {
        // Being ended after its day, or as the new Cortex let go of it.
        if (driving.has(id)) return viewOf(move);
        save(id, { stage: "checking", refusals: [], error: null });
      } else if (stage !== "waiting" && stage !== "rolling-back") return viewOf(move);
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
      const why = "You cancelled the move";
      save(id, { aborting: why });
      sending.get(id)?.abort(new Aborted(why));
      if (!driving.has(id)) await drive(id);
      else await driving.get(id);
      return viewOf(recordOf(id));
    },

    async finish(id) {
      const move = recordOf(id);
      const data = dataOf(move);
      if (data.stage === "done") return viewOf(move);
      finishBlock(data);
      const keptUntil = new Date(now().getTime() + SERVER_MOVE_KEEP_MS).toISOString();
      save(id, { stage: "done", keptUntil, error: null });
      host.moving.finished();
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
      rollbackBlock(data);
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
      const data = receiverDataOf(move);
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
        const data = dataOf(move);
        const { stage } = data;
        // A move that ended keeps no copy to send: one a stop left behind goes now, or at a sweep.
        if (isServerMoveOver(stage)) dropCopy(move.id);
        if (isServerMoveOver(stage) || ["allowing", "verifying"].includes(stage) || isHeld(data)) continue;
        void drive(move.id);
      }
    },

    sendingOn: () => movedAway() !== null,

    async sweep() {
      for (const move of store.serverMoves.all("from")) if (isServerMoveOver(dataOf(move).stage)) dropCopy(move.id);
      for (const move of store.serverMoves.all("from")) {
        if (dataOf(move).stage === "on-hold") await (isHeld(dataOf(move)) ? keepHeld(move.id) : drive(move.id));
      }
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
      for (const stop of sending.values()) stop.abort(new Unreachable("This server is stopping"));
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
