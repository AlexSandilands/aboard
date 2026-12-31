import { trustRank, type Device, type DeviceKind, type MachineTrust, type ManageAsk } from "@repo/contracts";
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

/** How long a computer's command line stays signed in after it was last used (ADR 0061). */
export const CLI_IDLE_MS = 90 * 24 * 60 * 60 * 1000;

export interface DevicesService {
  /**
   * Issues a credential. `token` is returned this once. A browser's expires, and a command line's once it isn't used for
   * as long; the others do too until `keep` says they are in use, unless `inUse` says it already is. With an `instanceId`, only that install can connect with it (ADR 0031).
   */
  add(input: {
    kind: DeviceKind;
    name: string;
    instanceId?: string;
    inUse?: boolean;
    replaces?: string | null;
    /** The browser this one was before (`signedInBefore`): signed out by this, its permission and its ask carried over. */
    before?: string | null;
    /** A browser let in with a setup link: whoever made that has a shell on Cortex's computer. */
    canManage?: boolean;
    /**
     * The desktop app, let in by a browser that is signed in. It never gets the permission by itself, not even while no
     * device has it: that browser may be one without it, and nobody signed in just now.
     */
    app?: boolean;
    /** The install the desktop app that signs in says it runs beside. */
    appOf?: string | null;
  }): {
    device: Device;
    token: string;
  };
  /** The device a credential belongs to, or null for one that is malformed, unknown, expired or revoked. */
  verify(token: string): Device | null;
  /** The browser a cookie was, signed in still or expired since; null for one that was signed out, or no browser's. */
  signedInBefore(token: string): Device | null;
  /**
   * The credential of an agent or a machine is in use: it lasts until it is revoked from now on. Not `verify`'s to say,
   * as a machine can still be refused after its credential was checked. Nothing happens for a browser's or a command line's.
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
  /** Throws what `setCanManage` would, and changes nothing. */
  checkCanManage(id: string, canManage: boolean): void;
  /**
   * Gives a browser "Can manage Cortex" (ADR 0051), or takes it away, and answers its ask either way. Throws CONFLICT for
   * the last one that can, VALIDATION for another kind of device, which never can.
   */
  setCanManage(id: string, canManage: boolean): Device;
  /**
   * Whether any signed-in browser can manage Cortex, or any but `besides`. While none can, the next browser to sign in
   * gets it.
   */
  managed(besides?: string | null): boolean;
  /** Whether this one can now: false for one that is gone or has run out. */
  canManage(id: string): boolean;
  /** This browser asks to manage Cortex. Asking twice is one ask; one that can already has nothing to ask. */
  ask(id: string): void;
  /** Its ask goes, as it took it back or was told Not now. Nothing happens when it asks for nothing any more. */
  endAsk(id: string): void;
  /** When each browser that asks did, oldest first. Not one that can't come back with its cookie: nobody waits there. */
  asks(): ManageAsk[];
  /** The install a desktop app says it runs beside, by the app's device. Nothing checked it. */
  appsOf(): Map<string, string>;
  /** A machine's credential's trust (ADR 0046); null for one that is gone, expired or of another kind. */
  trustOf(id: string): MachineTrust | null;
  /** Throws NOT_FOUND for a credential that is gone, VALIDATION for one that isn't a machine's. */
  setTrust(id: string, trust: MachineTrust): void;
  /** Whether agents on the machine with this credential may pass on the owner's yes (ADR 0056); false once it is gone. */
  passesOnYes(id: string): boolean;
  /** Throws as `setTrust` does. */
  setPassesOnYes(id: string, on: boolean): void;
  /** The number of the last lowering of any machine's trust, which an approval records: 0 before the first. */
  lastLowering(): number;
  /** The lowest level a machine's trust was lowered to after the lowering numbered `seq`, or null when it wasn't. */
  lowestAfter(id: string, seq: number): MachineTrust | null;
  /** Its credential stops working at once. Throws NOT_FOUND for an id there is none of. */
  revoke(id: string): void;
  /** Revokes every browser's credential but that of `keeping`. Returns the ids that went. */
  signOutOthers(keeping: string): string[];
}

/** How long the kinds last that always end: the others do once `keep` was said of them. */
const LIFETIME_MS: Partial<Record<DeviceKind, number>> = { browser: BROWSER_SESSION_MS, cli: CLI_IDLE_MS };

/** Field by field, so a column added later isn't sent to the browser by itself. */
const deviceOf = ({ id, kind, name, createdAt, lastUsedAt, expiresAt, canManage }: DeviceRecord): Device => ({
  id,
  kind,
  name,
  createdAt,
  lastUsedAt,
  expiresAt,
  canManage,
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
 * says where it was made. `sessionMark` names the sign-in setup browsers' cookies are read with now (signInConfig.ts).
 */
export function createDevicesService(
  core: Pick<Core, "server" | "now">,
  {
    boardId = null,
    machinesShared = () => false,
    sessionMark = null,
  }: { boardId?: string | null; machinesShared?: () => boolean; sessionMark?: string | null } = {},
): DevicesService {
  const { devices: repo, connectors, changes, write, devicesChanged } = core.server;
  const current = (record: DeviceRecord | null): record is DeviceRecord =>
    record !== null && (record.expiresAt === null || record.expiresAt > core.now().toISOString());
  /**
   * The browsers signed in with the sign-in setup in use. One whose cookie is from another (a new cookie secret, owner or
   * address) can't come back with it, so it doesn't count: else nobody could manage Cortex, and the next to sign in would
   * get nothing.
   */
  const signedIn = () =>
    repo
      .list()
      .filter(
        (d) =>
          current(d) &&
          d.kind === "browser" &&
          (sessionMark === null || d.sessionMark === null || d.sessionMark === sessionMark),
      );
  const managers = () => signedIn().filter((d) => d.canManage);
  /** The browser that is to manage Cortex, or not any more. Throws when that can't be. */
  const managing = (id: string, canManage: boolean): DeviceRecord => {
    const record = repo.get(id);
    if (!current(record)) throw notFound("Device", id);
    if (record.kind !== "browser") {
      throw new AppError("VALIDATION", "Only a browser or the desktop app can manage Cortex");
    }
    if (!canManage && record.canManage && !managers().some((d) => d.id !== id)) {
      throw new AppError("CONFLICT", `${record.name} is the last device that can manage Cortex. Allow another first`);
    }
    return record;
  };

  return {
    add({ kind, name, instanceId, inUse = false, replaces = null, before = null, canManage = false, ...from }) {
      const { app = false, appOf = null } = from;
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
          inUse && kind !== "browser" && kind !== "cli"
            ? null
            : new Date(now.getTime() + (LIFETIME_MS[kind] ?? UNUSED_CREDENTIAL_MS)).toISOString(),
        instanceId: instanceId ?? null,
        boardId: kind === "runner" ? boardId : null,
        trust: "ask",
        passesOnYes: false,
        replaces,
        canManage: false,
        askedAt: null,
        appOf: kind === "browser" ? appOf : null,
        sessionMark: kind === "browser" ? sessionMark : null,
      };
      write(() => {
        if (kind === "browser") {
          // Read in the write that adds it, so two that sign in at once aren't both the first; and before the expired
          // go, as the one it was before may be among them.
          const was = before === null ? null : repo.get(before);
          if (was) repo.delete(was.id);
          record.canManage = canManage || (was?.canManage ?? false) || (!app && managers().length === 0);
          record.askedAt = record.canManage ? null : (was?.askedAt ?? null);
          record.appOf ??= was?.appOf ?? null;
        }
        repo.deleteExpired(now.toISOString());
        repo.add(record);
      });
      devicesChanged();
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
        const until = record.kind === "cli" ? new Date(now.getTime() + CLI_IDLE_MS).toISOString() : null;
        if (until) record.expiresAt = until;
        write(() =>
          changes.quietly(() => {
            repo.touch(record.id, now.toISOString());
            if (until) repo.setExpiry(record.id, until);
          }),
        );
      }
      // Its cookie was read, so it is from the setup in use, whatever was thought of it.
      if (record.kind === "browser" && sessionMark !== null && record.sessionMark !== sessionMark) {
        write(() => repo.setSessionMark(record.id, sessionMark));
      }
      return deviceOf(record);
    },

    signedInBefore(token) {
      const record = recordFor(token, (id) => repo.get(id));
      return record?.kind === "browser" ? deviceOf(record) : null;
    },

    keep(id) {
      const record = repo.get(id);
      if (!record || LIFETIME_MS[record.kind] !== undefined || record.expiresAt === null) return;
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
      devicesChanged();
      return deviceOf({ ...record, name });
    },

    checkCanManage: (id, canManage) => void managing(id, canManage),

    setCanManage(id, canManage) {
      const device = write(() => {
        const record = managing(id, canManage);
        repo.setCanManage(id, canManage);
        return deviceOf({ ...record, canManage });
      });
      devicesChanged();
      return device;
    },

    managed: (besides = null) => managers().some((d) => d.id !== besides),
    canManage(id) {
      const record = repo.get(id);
      return current(record) && record.canManage;
    },

    ask(id) {
      const record = repo.get(id);
      if (!current(record) || record.kind !== "browser") throw notFound("Device", id);
      if (record.canManage || record.askedAt !== null) return;
      write(() => repo.setAsked(id, core.now().toISOString()));
      devicesChanged();
    },

    endAsk(id) {
      if (!repo.get(id)?.askedAt) return;
      write(() => repo.setAsked(id, null));
      devicesChanged();
    },

    asks: () =>
      signedIn()
        .flatMap(({ id, name, createdAt, askedAt }) =>
          askedAt === null ? [] : [{ id, name, signedInAt: createdAt, askedAt }],
        )
        .toSorted((a, b) => a.askedAt.localeCompare(b.askedAt)),

    appsOf: () => new Map(repo.list().flatMap((d) => (d.appOf === null ? [] : [[d.id, d.appOf] as const]))),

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

    passesOnYes(id) {
      const record = repo.get(id);
      return current(record) && record.passesOnYes;
    },

    setPassesOnYes(id, on) {
      const record = repo.get(id);
      if (!current(record)) throw notFound("Device", id);
      if (record.kind !== "runner") throw new AppError("VALIDATION", "Only a machine's agents pass on a yes");
      write(() => repo.setPassesOnYes(id, on));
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
      devicesChanged();
    },

    signOutOthers(keeping) {
      const others = repo.list().filter((d) => d.kind === "browser" && d.id !== keeping);
      write(() => {
        for (const { id } of others) repo.delete(id);
      });
      devicesChanged();
      return others.filter(current).map((d) => d.id);
    },
  };
}
