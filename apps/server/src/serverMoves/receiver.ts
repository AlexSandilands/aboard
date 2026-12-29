import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  BRAND,
  SERVER_MOVE_CODE_MS,
  SERVER_MOVE_COPY_MS,
  SERVER_MOVE_KEEP_MS,
  SERVER_MOVE_PROTOCOL,
  ServerMoveImages,
  ServerMoveManifest,
  ServerMoveSecrets,
  type Requester,
  type ServerMoveAllowRequest,
  type ServerMoveHello,
  type ServerMoveKey,
  type ServerMoveMissing,
  type ServerMoveReceiverState,
  type ServerMoveReceiverStatus,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import { migrationNames } from "../db/database.ts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import { SERVER_SCHEMA_VERSION } from "../db/serverDatabase.ts";
import { createPasskeysService } from "../services/access/passkeys.ts";
import { GENERAL_PROJECT_KEY } from "../services/projects.ts";
import { AppError } from "../errors.ts";
import { logInfo, messageOf, type Logger } from "../integrations/util.ts";
import { writePrivateJson } from "../privateFile.ts";
import { publicOrigin } from "../signInConfig.ts";
import { machinesOf, repointMachines, type Repointed } from "./runners.ts";
import {
  assemble,
  imagesMissing,
  keepOnly,
  removeIncoming,
  serverMoveDir,
  stillMissing,
  writeImagePart,
  writePart,
} from "./snapshot.ts";
import { checkStaged, prepareStaged, requestSwitch, setupLinkOf, stagedDir, type CopiedCredentials } from "./staged.ts";
import { createDevicesService } from "../services/access/devices.ts";
import type { ServerMoveTiming } from "./sender.ts";
import { receiverDataOf, type ReceiverData } from "./journal.ts";

// The new Cortex's side of a server move (ADR 0043, docs/features/server-moves.md). It answers the old Cortex, which
// makes every call with the key of this one move: it takes the copy in, builds and checks it apart, and switches to it
// by starting again on it. It comes up read-only and turns its boards on only once the old one confirms it let go, so
// the two are never both in charge.

/** Where the secret Move back takes is kept, sealed, on the Cortex the server moved to. */
export const RETURN_KEY_SECRET = "server-move-return-key";

interface PendingCode {
  challenge: string;
  from: string;
  by: Requester;
  expiresAt: number;
}

const ID_LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";
/** How long a copy waits for the old Cortex's next step before it is cancelled. */
const COPY_IDLE_MS = 30 * 60_000;
/** How long a built copy waits for the switch, which may wait for the owner to put the address in front of it. */
const BUILT_FOR_MS = 2 * 60 * 60_000;
/** Right after a rollback, how often and how long machines that hadn't connected here yet are tried again. */
const SEND_BACK_EVERY_MS = 2_000;
const SEND_BACK_FOR_MS = 60_000;
/** The General project's id, from its setting as stored: a JSON string. */
const generalIdOf = (value: string | undefined): string => {
  try {
    const id: unknown = value === undefined ? null : JSON.parse(value);
    return typeof id === "string" ? id : "";
  } catch {
    return value ?? "";
  }
};

export const newServerMoveId = (): string =>
  Array.from({ length: 16 }, () => ID_LETTERS[randomInt(ID_LETTERS.length)]).join("");
export const keyHashOf = (key: string): string => createHash("sha256").update(key).digest("hex");
const challengeOf = (secret: string): string => createHash("sha256").update(secret).digest("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** An address the owner's browser may be sent back to: https anywhere, plain http on this computer only. */
export function moveOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export interface ServerMoveReceiver {
  hello(): ServerMoveHello;
  /** Why this Cortex can't take a server in place of its own data; null when it is empty. */
  notEmpty(): string | null;
  /** The owner's yes, from their signed-in browser: a code for the old Cortex, good once for a minute. */
  allow(request: ServerMoveAllowRequest, owner: Requester): string;
  /** The code and the secret whose hash was the challenge, for the key; null for any other pair. Spends the code. */
  trade(code: string, secret: string): ServerMoveKey | null;
  /**
   * A move whose key the old Cortex handed this machine's runner, which started this Cortex for it. Moving back, the
   * key is the return key the copy here was left with.
   */
  acceptKey(input: { moveId: string; keyHash: string; from: string; backFrom: string | null }): void;
  /** Move back to a Cortex that still runs: the return key makes the move that brings the server back here. */
  back(returnKey: string, from: string): { moveId: string };
  /** The move `key` opens, when it is the move `id`. */
  opened(id: string, key: string): ServerMoveRecord | null;
  status(move: ServerMoveRecord): ServerMoveReceiverStatus;
  /** The images that come while the old Cortex's boards still run, and what of them isn't here yet. */
  images(move: ServerMoveRecord, images: ServerMoveImages): ServerMoveMissing;
  imagePart(move: ServerMoveRecord, fileIndex: number, index: number, bytes: Uint8Array): void;
  /** The old Cortex waits for its own work to end before the rest of the copy: what came is kept for it meanwhile. */
  wait(move: ServerMoveRecord): void;
  expect(move: ServerMoveRecord, manifest: ServerMoveManifest): ServerMoveMissing;
  part(move: ServerMoveRecord, fileIndex: number, index: number, bytes: Uint8Array): void;
  secrets(move: ServerMoveRecord, secrets: ServerMoveSecrets): void;
  /** Puts the copy together apart and checks it. */
  build(move: ServerMoveRecord): ServerMoveReceiverStatus;
  /** Makes the copy this host's and starts again on it. Asked again, the same. */
  commit(move: ServerMoveRecord): ServerMoveReceiverStatus;
  /** The old Cortex let go: the boards here run. */
  confirm(
    move: ServerMoveRecord,
    input: { returnKey: string; fromMachine: { id: string; name: string } | null; fromStops: boolean },
  ): Promise<ServerMoveReceiverStatus>;
  /** The owner goes back to the old Cortex: the boards here go off again and the machines go back. */
  rollback(move: ServerMoveRecord): Promise<ServerMoveReceiverStatus>;
  /** Ends a move before the switch: the copy goes. */
  cancel(move: ServerMoveRecord, why: string): ServerMoveReceiverStatus;
  /** At the start: a switch that just happened is an arrival. */
  resume(): void;
  /** Cancels what wasn't switched in time, and forgets moves past their week. */
  sweep(): void;
  /** The move that brought the server here, while it is the one in charge: for the panel and Move back. */
  arrived(): ServerMoveRecord | null;
  /** The copy runs here and waits for the old Cortex to let go: this Cortex's own runner stays where it connects. */
  waiting(): boolean;
  /**
   * A move here rolled back within the week: machines still connect, to be sent back to the old Cortex. One that
   * followed the server here but hadn't connected again when the owner rolled back would otherwise stay.
   */
  sendingBack(): ServerMoveRecord | null;
  /** Sends the machines connected here back to the old Cortex of a move that rolled back. */
  sendBack(): Promise<void>;
  close(): void;
  /** The old copy of the move that brought the server here was deleted. */
  oldDeleted(moveId: string): void;
}

export interface ReceiverDeps {
  host: BoardHost;
  /** Starts the server again on the same config, which switches to the copy first (staged.ts `applySwitch`). */
  relaunch: () => void;
  /** A move here is cancelled: whoever started this Cortex only for it stops it. Said more than once. */
  ended: (moveId: string) => void;
  timing?: Pick<ServerMoveTiming, "sendBackEveryMs">;
  log: Logger;
  now: () => Date;
}

export function createServerMoveReceiver({
  host,
  relaunch,
  ended,
  timing,
  log,
  now,
}: ReceiverDeps): ServerMoveReceiver {
  const sendBackEveryMs = timing?.sendBackEveryMs ?? SEND_BACK_EVERY_MS;
  const { store, config } = host;
  const codes = new Map<string, PendingCode>();
  let sendBackTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const dataOf = receiverDataOf;
  /** Sends every machine connected here back to the old Cortex of a move that rolled back within the week. */
  const sendBackNow = async (): Promise<Repointed[]> => {
    const move = receiver.sendingBack();
    if (!move) return [];
    const from = dataOf(move).from;
    const moved = await repointMachines(host, from);
    for (const machine of moved.filter((m) => m.state === "moved")) {
      logInfo(log, "server-moves", `sent ${machine.name} back to ${from}`);
    }
    return moved;
  };
  const sendBackSoon = (until: number) => {
    clearTimeout(sendBackTimer);
    const again = async () => {
      if (closed) return;
      try {
        const moved = await sendBackNow();
        if (moved.some((m) => m.state === "unreached") && now().getTime() < until) sendBackSoon(until);
      } catch (error) {
        log.warn(`[server-moves] ${messageOf(error)}`);
      }
    };
    sendBackTimer = setTimeout(() => void again(), sendBackEveryMs).unref();
  };
  /**
   * Revokes the credentials that came with the copy (`ReceiverData.copied`), and every passkey setup code: only what was
   * made on this host still opens it, and the owner signs in here again to read it. Straight from the tables, as the
   * last passkey is no reason to keep one here.
   */
  function shutOut(copied: CopiedCredentials | undefined): void {
    if (!copied) return;
    const devices = createDevicesService({ server: store, now });
    for (const id of copied.devices) {
      try {
        devices.revoke(id);
      } catch (error) {
        // Revoked here already.
        if (!(error instanceof AppError && error.code === "NOT_FOUND")) throw error;
      }
      host.credentialRevoked(id);
    }
    store.write(() => {
      for (const id of copied.passkeys) store.passkeys.remove(id);
      store.passkeys.clearSetupCodes();
    });
    logInfo(
      log,
      "server-moves",
      `shut ${copied.devices.length} device(s) and ${copied.passkeys.length} passkey(s) that came with the copy out of it`,
    );
  }

  /**
   * The rest of a roll back once its boards are archived (`rolling-back`): the machines sent back, the credentials that
   * came with the copy shut out of it (`shutOut`), and `rolled-back` saved. Never refused from here: a failure is
   * answered as one, so the old Cortex asks again, and a restart or the sweep finishes it too.
   */
  let finishing: Promise<ServerMoveRecord> | null = null;
  function finishRollback(move: ServerMoveRecord): Promise<ServerMoveRecord> {
    finishing ??= (async () => {
      try {
        const data = dataOf(move);
        const moved = await repointMachines(host, data.from);
        for (const machine of moved.filter((m) => m.state !== "moved")) {
          log.warn(`[server-moves] ${machine.name} wasn't sent back to ${data.from}: ${machine.why}`);
        }
        for (const board of manifestOf(move).boards) host.moving.left(board.id, data.from);
        // The copy stays here, archived, for the week: nothing that came with it opens it any more, so a credential the
        // owner revokes where the server runs again needn't be revoked here too.
        shutOut(data.copied);
        serverSecrets()?.remove(RETURN_KEY_SECRET);
        const back = save(fresh(move), {
          state: "rolled-back",
          data: { ...dataOf(fresh(move)), why: "Rolled back", rolledBackAt: now().toISOString() },
        });
        logInfo(log, "server-moves", `rolled back: the server is at ${data.from} again`);
        // A machine that was still connecting here is sent back once it does; the sweep keeps at it for the week.
        if (moved.some((m) => m.state === "unreached")) sendBackSoon(now().getTime() + SEND_BACK_FOR_MS);
        return back;
      } catch (error) {
        throw new AppError("INTERNAL", `The roll back is under way here and finishes by itself: ${messageOf(error)}`);
      } finally {
        finishing = null;
      }
    })();
    return finishing;
  }
  const finishRollbacks = () => {
    for (const move of store.serverMoves.all("to")) {
      if (move.state !== "rolling-back") continue;
      finishRollback(move).catch((error: unknown) => log.warn(`[server-moves] ${messageOf(error)}`));
    }
  };

  const fresh = (move: ServerMoveRecord): ServerMoveRecord => store.serverMoves.get(move.id) ?? move;
  const save = (move: ServerMoveRecord, change: Partial<ServerMoveRecord> & { data?: ReceiverData }) => {
    const next = { ...move, ...change, updatedAt: now().toISOString() };
    store.write(() => store.serverMoves.put(next));
    return next;
  };
  const dir = (move: ServerMoveRecord) => serverMoveDir(config.homeDir, move.id);
  /**
   * The passkey setup link the old Cortex shows its owner. One that lapsed (30 minutes) unused before the owner had a
   * passkey here is replaced, so a slow owner isn't left with no way in but a command on this machine (U-C1b). Not one
   * that was used, nor one a recovery code took the place of, nor once the owner has a passkey here, signed in or not:
   * the move key's holder gets no new way to add one (R9). Null for a link that no longer works, so the wizard doesn't
   * offer it (R8), and once the owner is signed in here, who needs none.
   */
  const setupLinkNow = (move: ServerMoveRecord, data: ReceiverData, ownerSignedIn: boolean): string | null => {
    const link = data.setupLink ?? null;
    if (link === null || ownerSignedIn) return null;
    const passkeys = createPasskeysService({ server: store, now }, { rpName: BRAND.name });
    const code = link.slice(link.indexOf("#code=") + "#code=".length);
    if (passkeys.setupCodeLive(code)) return link;
    if (passkeys.count() > 0 || !passkeys.setupCodeLapsed(code)) return null;
    const freshLink = setupLinkOf(address(), passkeys.issueSetupCode());
    const current = fresh(move);
    save(current, { data: { ...dataOf(current), setupLink: freshLink } });
    logInfo(log, "server-moves", "the passkey setup link lapsed before the owner signed in here: made a new one");
    return freshLink;
  };
  const address = () => (config.signIn ? publicOrigin(config.signIn, config.port) : `http://127.0.0.1:${config.port}`);
  /** The server's own secrets (`server.sqlite`), which any board's services reach, an archived one's too. */
  const serverSecrets = () => host.contexts()[0]?.services.serverSecrets ?? null;
  const stateOf = (move: ServerMoveRecord) => move.state as ServerMoveReceiverState;
  const requireState = (move: ServerMoveRecord, ...states: ServerMoveReceiverState[]) => {
    if (states.includes(stateOf(move))) return;
    const why = dataOf(move).why;
    throw new AppError(
      "CONFLICT",
      move.state === "cancelled"
        ? `The move was cancelled here${why ? `: ${why}` : ""}`
        : `The move can't do that now: it is ${move.state} here`,
    );
  };
  const copying = (move: ServerMoveRecord) => {
    if (Date.parse(dataOf(move).copyUntil) <= now().getTime()) {
      throw new AppError(
        "CONFLICT",
        "The move waited too long for the old Cortex, and was cancelled here: start it again there",
      );
    }
  };
  /**
   * The copy goes on while the old Cortex keeps sending: each step it takes moves the deadline on, so a big server on a
   * slow line has the time it needs, and one that stops is cancelled half an hour later. Saved at most once a minute.
   */
  const keepCopying = (move: ServerMoveRecord, forMs: number): void => {
    const current = fresh(move);
    const until = now().getTime() + forMs;
    if (until - Date.parse(dataOf(current).copyUntil) < 60_000) return;
    save(current, { data: { ...dataOf(current), copyUntil: new Date(until).toISOString() } });
  };
  /** The move as it is now, while it takes the copy in: a call may have waited for its body since its key was checked. */
  const taking = (move: ServerMoveRecord): ServerMoveRecord => {
    const current = fresh(move);
    requireState(current, "allowed");
    copying(current);
    return current;
  };
  /** The images each move announced, as last read or written: a part names one by its place in the list. */
  const imagesOf = new Map<string, ServerMoveImages>();
  const imagesPath = (move: ServerMoveRecord) => join(dir(move), "images.json");
  const imagesListed = (move: ServerMoveRecord): ServerMoveImages => {
    const known = imagesOf.get(move.id);
    if (known) return known;
    if (!existsSync(imagesPath(move))) throw new AppError("CONFLICT", "The move has no images to copy yet");
    const list = ServerMoveImages.parse(JSON.parse(readFileSync(imagesPath(move), "utf8")));
    imagesOf.set(move.id, list);
    return list;
  };
  const manifestOf = (move: ServerMoveRecord): ServerMoveManifest => {
    const manifest = dataOf(move).manifest;
    if (!manifest) throw new AppError("CONFLICT", "The move has nothing to copy yet");
    return manifest;
  };
  /** A move under way here, other than `except`: one at a time. */
  const underWay = (except?: string) =>
    store.serverMoves.all("to").find((m) => m.id !== except && ["allowed", "built", "switching"].includes(m.state));

  /** The move this copy left by, while Move back may still bring the server here. */
  const movedAway = (id: string): ServerMoveRecord | null => {
    const left = store.serverMoves.get(id);
    if (!left || left.side !== "from" || left.state !== "done") return null;
    const until = (left.data as { keptUntil?: string }).keptUntil;
    return until && Date.parse(until) > now().getTime() ? left : null;
  };

  function newMove(input: {
    id?: string;
    keyHash: string;
    from: string;
    by: Requester | null;
    backFrom: string | null;
  }): ServerMoveRecord {
    const at = now();
    const move: ServerMoveRecord = {
      id: input.id ?? newServerMoveId(),
      side: "to",
      state: "allowed",
      keyHash: input.keyHash,
      returnKeyHash: null,
      data: {
        from: input.from,
        by: input.by,
        copyUntil: new Date(at.getTime() + SERVER_MOVE_COPY_MS).toISOString(),
        finishBy: new Date(at.getTime() + SERVER_MOVE_KEEP_MS).toISOString(),
        backFrom: input.backFrom,
      } satisfies ReceiverData,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    };
    store.write(() => {
      for (const old of store.serverMoves.all("to")) {
        // Every Move back comes with the same return key: an earlier try with it (cancelled, refused, rolled back) lets
        // go of it, so the key opens this one alone.
        const keyHash = old.keyHash === input.keyHash ? null : old.keyHash;
        if (old.state === "allowed" || old.state === "built") {
          store.serverMoves.put({
            ...old,
            state: "cancelled",
            keyHash,
            data: { ...old.data, why: "Another move replaced it" },
          });
          rmSync(serverMoveDir(config.homeDir, old.id), { recursive: true, force: true });
        } else if (keyHash !== old.keyHash) {
          store.serverMoves.put({ ...old, keyHash });
        }
      }
      store.serverMoves.put(move);
    });
    return move;
  }

  function notEmpty(): string | null {
    const boards = host.list();
    if (boards.length > 1) return `It has ${boards.length} boards`;
    const [ctx] = host.contexts();
    if (ctx) {
      const tasks = (ctx.db.prepare("SELECT count(*) AS n FROM tasks").get() as { n: number }).n;
      // The General project every board makes for itself isn't anything of the owner's.
      const general = ctx.db
        .prepare("SELECT value_json AS value FROM settings WHERE key = ?")
        .get(GENERAL_PROJECT_KEY) as { value: string } | undefined;
      const projects = (
        ctx.db.prepare("SELECT count(*) AS n FROM projects WHERE id <> ?").get(generalIdOf(general?.value)) as {
          n: number;
        }
      ).n;
      if (tasks > 0 || projects > 0) return `Its board has ${tasks} tasks and ${projects} projects`;
    }
    const machines = machinesOf(host).length;
    if (machines > 0) return `${machines} machine${machines === 1 ? " is" : "s are"} connected to it`;
    return null;
  }

  const receiver: ServerMoveReceiver = {
    hello: () => ({
      protocol: SERVER_MOVE_PROTOCOL,
      serverSchema: SERVER_SCHEMA_VERSION,
      boardSchema: migrationNames().at(-1)!,
      imagesFirst: true,
    }),

    notEmpty,

    allow(request, owner) {
      const why = notEmpty();
      if (why) {
        throw new AppError(
          "CONFLICT",
          `${why}, and a server move replaces all of it. Move the server to an empty Cortex.`,
        );
      }
      const from = moveOrigin(request.from);
      if (!from) throw new AppError("VALIDATION", "The move names an address that isn't one");
      for (const [code, pending] of codes) if (pending.expiresAt <= now().getTime()) codes.delete(code);
      const code = randomBytes(24).toString("base64url");
      codes.set(code, {
        challenge: request.challenge,
        from,
        by: owner,
        expiresAt: now().getTime() + SERVER_MOVE_CODE_MS,
      });
      return code;
    },

    trade(code, secret) {
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || pending.expiresAt <= now().getTime() || !same(challengeOf(secret), pending.challenge)) {
        return null;
      }
      if (notEmpty()) return null;
      const key = randomBytes(32).toString("base64url");
      const move = newMove({ keyHash: keyHashOf(key), from: pending.from, by: pending.by, backFrom: null });
      logInfo(log, "server-moves", `the owner allowed moving the server at ${pending.from} here`);
      return { moveId: move.id, key };
    },

    acceptKey({ moveId, keyHash, from, backFrom }) {
      const known = store.serverMoves.get(moveId);
      if (known?.side === "to" && known.keyHash === keyHash) return;
      let left: ServerMoveRecord | null = null;
      if (backFrom) {
        // Found by its return key, as `back` does: the move's id there is the new host's, which differs from this
        // one's when it went to a Cortex at an address.
        left = store.serverMoves.byReturnKeyHash(keyHash);
        if (!left || !movedAway(left.id)) {
          throw new AppError("CONFLICT", "The copy here wasn't left by that move, or its week is over");
        }
      } else {
        const why = notEmpty();
        if (why) throw new AppError("CONFLICT", `${why}: the Cortex here isn't empty`);
      }
      newMove({ id: moveId, keyHash, from, by: null, backFrom: left?.id ?? null });
      logInfo(log, "server-moves", `a move of the server at ${from} here is under way`);
    },

    back(returnKey, from) {
      const left = store.serverMoves.byReturnKeyHash(keyHashOf(returnKey));
      if (!left || !movedAway(left.id)) {
        throw new AppError("CONFLICT", "Move back isn't open here: its week is over, or this copy wasn't left by it");
      }
      // The return key opens the move back as its key: the old Cortex has nothing else to bring.
      const move = newMove({ keyHash: keyHashOf(returnKey), from, by: null, backFrom: left.id });
      logInfo(log, "server-moves", `the server at ${from} moves back here`);
      return { moveId: move.id };
    },

    opened(id, key) {
      const move = store.serverMoves.byKeyHash(keyHashOf(key));
      if (!move || move.id !== id || move.side !== "to") return null;
      return Date.parse(dataOf(move).finishBy) > now().getTime() ? move : null;
    },

    status(move) {
      const data = dataOf(move);
      // Machines and sign-ins only while the move is verified: a roll back answered again needs no more than its state.
      const switched = ["arrived", "on"].includes(move.state);
      const arrivedAt = data.arrivedAt ? Date.parse(data.arrivedAt) : Infinity;
      const connected = new Set<string>();
      if (switched) {
        const { connections } = host.scope(host.defaultId()).machines;
        for (const machine of machinesOf(host)) {
          const route = machine.routes.find((r) => r.kind === "socket");
          if (!route || route.kind !== "socket") continue;
          try {
            connections.open(route.deviceId);
            connected.add(machine.id);
          } catch {
            // Not connected.
          }
        }
      }
      const ownerSignedIn =
        switched &&
        store.devices
          .list()
          .some(
            (device) =>
              device.kind === "browser" &&
              Math.max(Date.parse(device.createdAt), device.lastUsedAt ? Date.parse(device.lastUsedAt) : 0) >=
                arrivedAt,
          );
      return {
        id: move.id,
        state: stateOf(move),
        why: data.why ?? null,
        address: address(),
        signIn: config.signIn?.provider.kind ?? "none",
        setupLink: move.state === "on" || move.state === "arrived" ? setupLinkNow(move, data, ownerSignedIn) : null,
        runners: switched
          ? machinesOf(host).map((m) => ({ id: m.id, name: m.name, connected: connected.has(m.id) }))
          : [],
        ownerSignedIn,
      };
    },

    images(move, images) {
      taking(move);
      const list = ServerMoveImages.parse(images);
      mkdirSync(dir(move), { recursive: true });
      // Beside the parts, not in the move's row, which each part reads and may write.
      writePrivateJson(imagesPath(move), list);
      imagesOf.set(move.id, list);
      keepCopying(move, COPY_IDLE_MS);
      return imagesMissing(dir(move), list.files);
    },

    imagePart(move, fileIndex, index, bytes) {
      taking(move);
      writeImagePart(dir(move), imagesListed(move).files, fileIndex, index, bytes);
      keepCopying(move, COPY_IDLE_MS);
    },

    wait(move) {
      taking(move);
      keepCopying(move, COPY_IDLE_MS);
    },

    expect(move, manifest) {
      taking(move);
      const parsed = ServerMoveManifest.parse(manifest);
      if (parsed.serverSchema > SERVER_SCHEMA_VERSION || !migrationNames().includes(parsed.boardSchema)) {
        throw new AppError(
          "CONFLICT",
          "This Cortex is older than the one that moves, and can't read its data. Update it, then move again.",
        );
      }
      // An image that came ahead and was deleted there since goes, as does anything of an earlier list.
      keepOnly(dir(move), parsed);
      const next = save(fresh(move), { data: { ...dataOf(fresh(move)), manifest: parsed } });
      keepCopying(next, COPY_IDLE_MS);
      return stillMissing(dir(next), parsed);
    },

    part(move, fileIndex, index, bytes) {
      taking(move);
      writePart(dir(move), manifestOf(move), fileIndex, index, bytes);
      keepCopying(move, COPY_IDLE_MS);
    },

    secrets(move, secrets) {
      taking(move);
      mkdirSync(dir(move), { recursive: true });
      writePrivateJson(join(dir(move), "secrets.json"), ServerMoveSecrets.parse(secrets));
      keepCopying(move, COPY_IDLE_MS);
    },

    build(move) {
      if (move.state === "built") return receiver.status(move);
      requireState(move, "allowed");
      copying(move);
      const manifest = manifestOf(move);
      const staged = stagedDir(config.homeDir, move.id);
      try {
        // Again now: this Cortex may have been used since the owner allowed the move.
        const why = dataOf(move).backFrom ? null : notEmpty();
        if (why) throw new AppError("CONFLICT", `${why}: the Cortex here isn't empty any more`);
        assemble(dir(move), manifest, staged);
        checkStaged(staged, manifest);
      } catch (error) {
        rmSync(staged, { recursive: true, force: true });
        throw error;
      }
      removeIncoming(dir(move));
      rmSync(imagesPath(move), { force: true });
      imagesOf.delete(move.id);
      logInfo(log, "server-moves", `built the copy from ${dataOf(move).from} apart, and checked it`);
      // The switch has a window of its own: the owner may still be putting the new address in front of it.
      const built = save(fresh(move), { state: "built" });
      keepCopying(built, BUILT_FOR_MS);
      return receiver.status(fresh(built));
    },

    commit(move) {
      if (move.state === "switching") return receiver.status(move);
      requireState(move, "built");
      copying(move);
      if (!config.signIn) throw new AppError("CONFLICT", "Only a Cortex takes a server move");
      const data = dataOf(move);
      const manifest = manifestOf(move);
      const secretsFile = join(dir(move), "secrets.json");
      const secrets = existsSync(secretsFile)
        ? ServerMoveSecrets.parse(JSON.parse(readFileSync(secretsFile, "utf8")))
        : null;
      const at = now();
      const switching = { ...data, switchedAt: at.toISOString() };
      // Into the copy: the row this Cortex has once it runs on it. Its own database stays as it is until the switch.
      prepareStaged(stagedDir(config.homeDir, move.id), manifest, {
        move: (code, copied) => ({
          ...move,
          state: "switching",
          updatedAt: at.toISOString(),
          data: { ...switching, setupLink: code ? setupLinkOf(address(), code) : null, copied } satisfies ReceiverData,
        }),
        secrets,
        cookieSecret: config.signIn.cookieSecret,
        passkeySetup: config.signIn.provider.kind === "passkey",
        from: data.from,
        to: address(),
        now: at,
      });
      rmSync(secretsFile, { force: true });
      requestSwitch(config.homeDir, move.id);
      const saved = save(fresh(move), { state: "switching", data: switching });
      logInfo(log, "server-moves", `switching to the copy from ${data.from}: starting again`);
      // After the answer has gone out.
      setTimeout(relaunch, 200).unref();
      return receiver.status(saved);
    },

    async confirm(move, { returnKey, fromMachine, fromStops }) {
      if (move.state === "on") {
        // A confirm again: the old Cortex lost the answer and made another return key, which is the one it keeps.
        serverSecrets()?.set(RETURN_KEY_SECRET, returnKey);
        return receiver.status(move);
      }
      requireState(move, "arrived");
      const manifest = manifestOf(move);
      for (const board of manifest.boards.filter((b) => b.active)) await host.moving.stay(board.id);
      serverSecrets()?.set(RETURN_KEY_SECRET, returnKey);
      const data = dataOf(fresh(move));
      const on = save(fresh(move), {
        state: "on",
        data: { ...data, confirmedAt: now().toISOString(), fromMachine, fromStops },
      });
      // Told on a board that runs: the first may be archived, and nothing is written there. The boards run here from
      // now on, so a notice that can't be written is only logged: the answer must say so, or the old host waits.
      try {
        host
          .readable()
          .find((b) => !b.archived)
          ?.ctx.services.notifications.notify({
            kind: "backup_notice",
            title: "The server moved here",
            body:
              `Every board, device and machine came from ${data.from}, which keeps an archived copy for a week. Apps ` +
              `you connected by signing in connect again at ${address()}/mcp.`,
            dedupeKey: `server-move:${move.id}`,
          });
      } catch (error) {
        log.warn(`[server-moves] the notice of the move couldn't be written: ${messageOf(error)}`);
      }
      logInfo(log, "server-moves", `the move from ${data.from} is confirmed: the boards here run`);
      return receiver.status(on);
    },

    async rollback(move) {
      if (move.state === "rolled-back") return receiver.status(move);
      requireState(move, "arrived", "on", "rolling-back");
      if (move.state !== "rolling-back") {
        const data = dataOf(move);
        // The one point it can still refuse: every board is checked, and either all are archived with the roll back
        // recorded, or nothing changes (work under way, say), and the server goes on here as it was.
        await host.moving.leaveAll(
          manifestOf(move).boards.map((b) => b.id),
          { to: data.from },
          () => {
            const current = fresh(move);
            store.serverMoves.put({
              ...current,
              state: "rolling-back",
              updatedAt: now().toISOString(),
              data: { ...dataOf(current), why: "Rolling back" } satisfies ReceiverData,
            });
          },
        );
        logInfo(log, "server-moves", `rolling back to ${data.from}: the boards here are archived`);
      }
      return receiver.status(await finishRollback(fresh(move)));
    },

    cancel(move, why) {
      if (move.state !== "cancelled") requireState(move, "allowed", "built");
      // Once this call is answered: over a machine's connection, the answer goes out through this Cortex.
      setTimeout(() => ended(move.id), 200).unref();
      if (move.state === "cancelled") return receiver.status(move);
      rmSync(dir(move), { recursive: true, force: true });
      imagesOf.delete(move.id);
      logInfo(log, "server-moves", `a move from ${dataOf(move).from} was cancelled: ${why}`);
      return receiver.status(save(move, { state: "cancelled", data: { ...dataOf(move), why } }));
    },

    resume() {
      for (const move of store.serverMoves.all("to")) {
        if (move.state !== "switching") continue;
        // Only once the switch happened is this Cortex on the copy: its own row then says `switching` in the copy.
        if (!dataOf(move).manifest) continue;
        save(move, { state: "arrived", data: { ...dataOf(move), arrivedAt: now().toISOString() } });
        rmSync(join(dir(move), "before"), { recursive: true, force: true });
        logInfo(log, "server-moves", `running on the copy from ${dataOf(move).from}, read-only until it is confirmed`);
      }
      // A roll back a stop cut short: its boards are archived already, and it finishes.
      finishRollbacks();
    },

    sweep() {
      finishRollbacks();
      const at = now().getTime();
      for (const move of store.serverMoves.all("to")) {
        const data = dataOf(move);
        if ((move.state === "allowed" || move.state === "built") && Date.parse(data.copyUntil) <= at) {
          try {
            receiver.cancel(move, "Nothing came from the old Cortex for too long");
          } catch (error) {
            log.warn(`[server-moves] couldn't cancel a move that ran out of time: ${messageOf(error)}`);
          }
        } else if (move.state === "cancelled" && Date.parse(data.finishBy) <= at) {
          store.write(() => store.serverMoves.delete(move.id));
        }
      }
      if (!underWay()) {
        for (const move of store.serverMoves.all("to")) {
          if (move.state !== "cancelled") continue;
          rmSync(dir(move), { recursive: true, force: true });
          ended(move.id);
        }
      }
    },

    arrived() {
      return store.serverMoves.all("to").find((m) => m.state === "on") ?? null;
    },

    waiting: () => store.serverMoves.all("to").some((m) => m.state === "arrived"),

    sendingBack() {
      const at = now().getTime();
      return (
        store.serverMoves.all("to").find((m) => {
          // Rolling back too: its machines are told over connections its archived boards keep open.
          if (m.state === "rolling-back") return true;
          const since = dataOf(m).rolledBackAt;
          return m.state === "rolled-back" && since !== undefined && Date.parse(since) + SERVER_MOVE_KEEP_MS > at;
        }) ?? null
      );
    },

    async sendBack() {
      await sendBackNow();
    },

    close() {
      closed = true;
      clearTimeout(sendBackTimer);
    },

    oldDeleted(moveId) {
      const move = store.serverMoves.get(moveId);
      if (move) save(move, { data: { ...dataOf(move), oldDeleted: true } });
    },
  };
  return receiver;
}
