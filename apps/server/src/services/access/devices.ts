import { trustRank, type Device, type DeviceKind, type MachineTrust } from "@repo/contracts";
import { AppError, notFound } from "../../errors.ts";
import type { DeviceRecord } from "../../db/repos/devices.ts";
import type { Core } from "../core.ts";
import type { ConnectorAccessRepo } from "../../db/repos/connectorAccess.ts";
import { TOUCH_INTERVAL_MS, newCredential, recordFor, sha256 } from "./credentials.ts";

// The credentials of a board in the cloud (docs/features/cortex.md#sign-in-and-devices, ADR 0026). This server issues
// them itself: the sign-in service only says who is at the browser, and a credential works without it from then on.

/** How long a browser stays signed in. Fixed from the sign-in, so a stolen cookie stops working too. */
export const BROWSER_SESSION_MS = 90 * 24 * 60 * 60 * 1000;

/** How long a new credential of an agent or a machine waits for its first use, as a join code does. */
export const UNUSED_CREDENTIAL_MS = 10 * 60 * 1000;

export interface DevicesService {
  /**
   * Issues a credential. `token` is returned this once. A browser's expires; the others do too until `keep` says they
   * are in use, unless `inUse` says it already is. With an `instanceId`, only that install can connect with it (ADR 0031).
   */
  add(input: { kind: DeviceKind; name: string; instanceId?: string; inUse?: boolean; replaces?: string | null }): {
    device: Device;
    token: string;
  };
  /** The device a credential belongs to, or null for one that is malformed, unknown, expired or revoked. */
  verify(token: string): Device | null;
  /**
   * The credential of an agent or a machine is in use: it lasts until it is revoked from now on. Not `verify`'s to say,
   * as a machine can still be refused after its credential was checked. Nothing happens for a browser's.
   */
  keep(id: string): void;
  /** Whether a device let in earlier still is: what a long-lived connection asks before it sends more. */
  active(id: string): boolean;
  list(): Device[];
  /** Whether it is a machine's credential for another board of this server, which alone takes its connection. */
  ofAnotherBoard(id: string): boolean;
  /** The install a machine's credential was made for; null for one made by hand. */
  madeFor(id: string): string | null;
  /** The machine's credential a join proved the install has, which this one may take the place of; null for none. */
  replacesOf(id: string): string | null;
  /** The credentials this board made for that install, oldest first. */
  ofInstance(instanceId: string): Device[];
  rename(id: string, name: string): Device;
  /** A machine's credential's trust (ADR 0046); null for one that is gone, expired or of another kind. */
  trustOf(id: string): MachineTrust | null;
  /** Throws NOT_FOUND for a credential that is gone, VALIDATION for one that isn't a machine's. */
  setTrust(id: string, trust: MachineTrust): void;
  /** The number of the last lowering of any machine's trust, which an approval records: 0 before the first. */
  lastLowering(): number;
  /** The lowest level a machine's trust was lowered to after the lowering numbered `seq`, or null when it wasn't. */
  lowestAfter(id: string, seq: number): MachineTrust | null;
  /** Its credential stops working at once. Throws NOT_FOUND for an id there is none of. */
  revoke(id: string): void;
  /** Revokes every browser's credential but that of `keeping`. Returns the ids that went. */
  signOutOthers(keeping: string): string[];
}

/** Field by field, so a column added later isn't sent to the browser by itself. */
const deviceOf = ({ id, kind, name, createdAt, lastUsedAt, expiresAt }: DeviceRecord): Device => ({
  id,
  kind,
  name,
  createdAt,
  lastUsedAt,
  expiresAt,
});

/**
 * The device, with the hash of the access key `token` brings in place of its own, while that key is one of its
 * connection's and current; null otherwise, so `recordFor` refuses it.
 */
function accessKeyOf(
  device: DeviceRecord,
  token: string,
  connectors: ConnectorAccessRepo,
  now: Date,
): DeviceRecord | null {
  const secretHash = sha256(token.slice(token.indexOf(".") + 1));
  const key = connectors.token(device.id, secretHash);
  return key?.kind === "access" && key.expiresAt > now.toISOString() ? { ...device, secretHash } : null;
}

/**
 * `boardId` is this board, which a machine's credential is for; null on a server with no list of boards. Once the
 * machines are the server's (`machinesShared`, ADR 0038), a machine's credential is for every board, and `boardId` only
 * says where it was made.
 */
export function createDevicesService(
  core: Pick<Core, "server" | "now">,
  { boardId = null, machinesShared = () => false }: { boardId?: string | null; machinesShared?: () => boolean } = {},
): DevicesService {
  const { devices: repo, connectors, write } = core.server;
  const current = (record: DeviceRecord | null): record is DeviceRecord =>
    record !== null && (record.expiresAt === null || record.expiresAt > core.now().toISOString());

  return {
    add({ kind, name, instanceId, inUse = false, replaces = null }) {
      const now = core.now();
      const { id, token, secretHash } = newCredential();
      const record: DeviceRecord = {
        id,
        kind,
        name,
        secretHash,
        createdAt: now.toISOString(),
        lastUsedAt: null,
        expiresAt:
          inUse && kind !== "browser"
            ? null
            : new Date(now.getTime() + (kind === "browser" ? BROWSER_SESSION_MS : UNUSED_CREDENTIAL_MS)).toISOString(),
        instanceId: instanceId ?? null,
        boardId: kind === "runner" ? boardId : null,
        trust: "ask",
        replaces,
      };
      write(() => {
        repo.deleteExpired(now.toISOString());
        repo.add(record);
      });
      return { device: deviceOf(record), token };
    },

    verify(token) {
      // A connection an app made by signing in has keys that change (ADR 0035); the device's own secret is never handed out.
      const record = recordFor(token, (id) => {
        const found = repo.get(id);
        return found?.kind === "connector" && connectors.grant(id)
          ? accessKeyOf(found, token, connectors, core.now())
          : found;
      });
      if (!current(record)) return null;
      const now = core.now();
      if (!record.lastUsedAt || now.getTime() - Date.parse(record.lastUsedAt) > TOUCH_INTERVAL_MS) {
        record.lastUsedAt = now.toISOString();
        write(() => repo.touch(record.id, now.toISOString()));
      }
      return deviceOf(record);
    },

    keep(id) {
      const record = repo.get(id);
      if (!record || record.kind === "browser" || record.expiresAt === null) return;
      write(() => repo.clearExpiry(id));
    },

    active: (id) => current(repo.get(id)),
    list: () => repo.list().filter(current).map(deviceOf),
    ofAnotherBoard: (id) => {
      const made = repo.get(id)?.boardId ?? null;
      return made !== null && made !== boardId && !machinesShared();
    },
    madeFor: (id) => repo.get(id)?.instanceId ?? null,
    replacesOf: (id) => repo.get(id)?.replaces ?? null,
    ofInstance: (instanceId) =>
      repo
        .list()
        .filter((d) => d.instanceId === instanceId && (d.boardId === boardId || machinesShared()) && current(d))
        .map(deviceOf),

    rename(id, name) {
      const record = repo.get(id);
      if (!current(record)) throw notFound("Device", id);
      write(() => repo.rename(id, name));
      return deviceOf({ ...record, name });
    },

    trustOf(id) {
      const record = repo.get(id);
      return current(record) && record.kind === "runner" ? record.trust : null;
    },

    setTrust(id, trust) {
      const record = repo.get(id);
      if (!current(record)) throw notFound("Device", id);
      if (record.kind !== "runner") throw new AppError("VALIDATION", "Only a machine's credential is trusted");
      write(() => {
        repo.setTrust(id, trust);
        if (trustRank(trust) < trustRank(record.trust)) repo.addLowering(id, trust, core.now().toISOString());
      });
    },

    lastLowering: () => repo.lastLowering(),

    lowestAfter(id, seq) {
      const levels = repo.loweredAfter(id, seq);
      return levels.length === 0 ? null : levels.reduce((low, l) => (trustRank(l) < trustRank(low) ? l : low));
    },

    revoke(id) {
      const gone = write(() => {
        connectors.deleteConnection(id);
        return repo.delete(id);
      });
      if (gone === 0) throw notFound("Device", id);
    },

    signOutOthers(keeping) {
      const others = repo.list().filter((d) => d.kind === "browser" && d.id !== keeping);
      write(() => {
        for (const { id } of others) repo.delete(id);
      });
      return others.filter(current).map((d) => d.id);
    },
  };
}
