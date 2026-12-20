import { randomUUID } from "node:crypto";
import type { Device, JoinCodeStatus, JoinInput, NewJoinCode } from "@repo/contracts";
import { AppError, notFound } from "../../errors.ts";
import type { Core } from "../core.ts";
import { sha256 } from "../access/credentials.ts";
import type { DevicesService } from "../access/devices.ts";
import { createFailureLimit, type FailureLimit } from "../access/failureLimit.ts";
import type { FleetService } from "./fleet.ts";
import { JOIN_CODE_LENGTH, formatCode, newCode, normalizeCode } from "../access/oneTimeCode.ts";

// The codes a machine joins this board with (docs/features/fleet.md#joining-with-a-code, ADR 0031). In memory, hashed:
// a restart cancels one, and none is ever in a backup.

/** Long enough to walk to the machine and type it, short enough that a leaked one is stale. */
export const JOIN_CODE_TTL_MS = 10 * 60 * 1000;
/** How many codes are remembered, so the window that shows one can still say what became of it. */
const REMEMBERED = 10;

export interface JoinCodesService {
  /**
   * A new code, shown once. It cancels the one before it. `thisComputer` is for the code Cortex joins its own runner with,
   * in-process (localRunner.ts): the only one that may join as that runner's install.
   */
  create(options?: { thisComputer?: boolean }): NewJoinCode;
  /** Whether this is the board whose code it is, so a machine that names no board gets to the right one. Says nothing else. */
  issued(code: string): boolean;
  /** Throws NOT_FOUND for a code from before a restart, or long gone. */
  get(id: string): JoinCodeStatus;
  /** Cancels a code nobody has used. One already used stays as it is. */
  cancel(id: string): void;
  /**
   * Swaps the code for a credential that only `machine` can connect with, returned this once. Throws VALIDATION with the same
   * words for a code that is wrong, used, expired or cancelled (or after too many wrong ones from `peer`), and CONFLICT,
   * with the code still good, for a machine the board reaches in another way.
   */
  take(input: JoinInput, peer: string | null): { device: Device; token: string };
  /** The machine connected with the credential a code was swapped for. Nothing happens for any other credential. */
  joined(deviceId: string, machine: { id: string; name: string }): void;
  /**
   * Whether the credential a code was swapped for may take the place of `active`, a machine's credential that still
   * works, as it connects: only the one the join proved it had, or any for this computer's runner. False for a
   * credential no code here gave, as after a restart.
   */
  mayReplace(deviceId: string, active: string): boolean;
  /** The install that joined as the machine `id` has another machine's place now. */
  replaced(id: string, machine: { id: string; name: string }): void;
}

interface Entry {
  id: string;
  hash: string;
  expiresAt: string;
  state: "waiting" | "taken" | "joined" | "cancelled";
  deviceId: string | null;
  machine: JoinCodeStatus["machine"];
  thisComputer: boolean;
}

export function createJoinCodesService(
  core: Pick<Core, "now">,
  deps: {
    devices: DevicesService;
    fleet: FleetService;
    /** Counted for every board of the server together, so several boards don't mean several tries. */
    wrongCodes?: FailureLimit;
    /** A Cortex's: the instance id of this computer's runner inside it. */
    ownRunner?: () => string | null;
  },
): JoinCodesService {
  const { devices, fleet } = deps;
  const wrongCodes = deps.wrongCodes ?? createFailureLimit(() => core.now());
  /** Newest first. Only the first can still be waiting. */
  const entries: Entry[] = [];

  const expired = (entry: Entry) => entry.state === "waiting" && entry.expiresAt <= core.now().toISOString();
  const cancel = (entry: Entry | undefined) => {
    if (entry?.state === "waiting" && !expired(entry)) entry.state = "cancelled";
  };
  const find = (id: string): Entry => {
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw notFound("Join code", id);
    return entry;
  };

  return {
    create(options) {
      cancel(entries[0]);
      const code = newCode(JOIN_CODE_LENGTH);
      const entry: Entry = {
        id: randomUUID(),
        hash: sha256(code),
        expiresAt: new Date(core.now().getTime() + JOIN_CODE_TTL_MS).toISOString(),
        state: "waiting",
        deviceId: null,
        machine: null,
        thisComputer: options?.thisComputer ?? false,
      };
      entries.unshift(entry);
      entries.length = Math.min(entries.length, REMEMBERED);
      return { id: entry.id, code: formatCode(code), expiresAt: entry.expiresAt };
    },

    issued(code) {
      const hash = sha256(normalizeCode(code));
      return entries.some((e) => e.hash === hash);
    },

    get(id) {
      const entry = find(id);
      const { state, expiresAt, machine } = entry;
      return { id, state: expired(entry) ? "expired" : state, expiresAt, machine };
    },

    cancel: (id) => cancel(find(id)),

    // Without an await from the look to the mark, so of two machines with one code only one gets it.
    take({ code, machine, credential }, peer) {
      if (wrongCodes.exceeded(peer)) {
        throw new AppError("VALIDATION", "Too many wrong codes. Wait a minute and try again.");
      }
      const hash = sha256(normalizeCode(code));
      const entry = entries.find((e) => e.hash === hash && e.state === "waiting" && !expired(e));
      if (!entry) {
        wrongCodes.failed(peer);
        throw new AppError("VALIDATION", "That code is wrong, already used or expired. Make a new one on the board.");
      }
      // The instance id is no secret (GET /api/fleet, a runner's descriptor), so a code can't take a machine's place by
      // naming it: not this computer's runner's, and not one whose credential still works (M1). The code stays good.
      const own = deps.ownRunner?.() ?? null;
      if (own !== null && machine.instanceId === own && !entry.thisComputer) {
        throw new AppError(
          "CONFLICT",
          "That is this computer's runner, which joins by itself. Use the code on another machine.",
        );
      }
      const known = fleet.byInstance(machine.instanceId);
      let replaces: string | null = null;
      if (known && !entry.thisComputer) {
        const sockets = known.routes.flatMap((r) => (r.kind === "socket" ? [r.deviceId] : []));
        // The install itself joining again (`connect` with a new code) shows the credential it has.
        const shown = credential === undefined ? null : (devices.verify(credential)?.id ?? null);
        const proven = shown !== null && sockets.includes(shown);
        if (proven) replaces = shown;
        if (!proven && sockets.some((id) => devices.active(id))) {
          throw new AppError(
            "CONFLICT",
            `This machine is ${known.name} on the board, and its credential still works. Join from that machine, or ` +
              "revoke the credential on the board first.",
          );
        }
      }
      const name = known?.name ?? fleet.freeName(machine.name);
      // With the credential, not only the code: a restart, or ten newer codes, forget the code (R6).
      const added = devices.add({ kind: "runner", name, instanceId: machine.instanceId, replaces });
      entry.state = "taken";
      entry.deviceId = added.device.id;
      entry.machine = { name, id: null, again: known !== null };
      return added;
    },

    mayReplace(deviceId, active) {
      const entry = entries.find((e) => e.deviceId === deviceId && e.state === "taken");
      if (entry?.thisComputer) return true;
      const replaces = devices.replacesOf(deviceId);
      return replaces !== null && replaces === active;
    },

    joined(deviceId, { id, name }) {
      const entry = entries.find((e) => e.deviceId === deviceId && e.state === "taken");
      if (!entry?.machine) return;
      entry.state = "joined";
      entry.machine = { ...entry.machine, id, name };
    },

    replaced(gone, { id, name }) {
      for (const entry of entries) if (entry.machine?.id === gone) entry.machine = { ...entry.machine, id, name };
    },
  };
}
