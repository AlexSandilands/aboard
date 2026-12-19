import type { DevicesChange } from "../../serverMoves/index.ts";
import {
  type CallerTrust,
  AddDeviceInput,
  DEVICES_PATH,
  PASSKEYS_PATH,
  RenameDeviceInput,
  RenamePasskeyInput,
  SESSION_PATH,
  SIGN_OUT_OTHERS_PATH,
  type AddDeviceResult,
  type DeviceList,
  type DeviceMachine,
  type PasskeyList,
  type SessionInfo,
  type SignOutOthersResult,
} from "@repo/contracts";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import type { Integrations } from "../../integrations/types.ts";
import type { DevicesService } from "../../services/devices.ts";
import type { PasskeysService } from "../../services/passkeys.ts";
import { deviceOf, isLocalOwner } from "../caller.ts";
import { ownerOnly } from "../publicGuard.ts";
import { errorResponse, handle, idParam, noContent, parseBody } from "../respond.ts";

export interface DeviceRoutes {
  config: AppContext["config"];
  devices: DevicesService;
  /** The machines that joined, by the credential each connects with. */
  machines: () => Map<string, DeviceMachine>;
  credentialRevoked: (deviceId: string) => void;
  /** A machine's credential's trust (ADR 0046), `self` for this computer's runner; null for the other kinds. */
  trustOf: (deviceId: string) => CallerTrust | null;
  /** Where an app that connected by signing in sends the owner back to; null for any other device. */
  redirectOf: (deviceId: string) => string | null;
  /** The owner's passkeys, listed beside the devices when the server signs in with them. */
  passkeys: PasskeysService;
  /** Why a change to them is refused now: the server moves away, or moved (`ServerMoves.devicesRefusal`). */
  refusal?: (change?: DevicesChange) => string | null;
  /** A device or passkey was revoked (`ServerMoves.revoked`). */
  revoked?: () => void;
}

/** The host of an app's callback, or its scheme for one of an app's own. */
const returnHost = (redirectUri: string): string => {
  const url = new URL(redirectUri);
  return url.host || url.protocol;
};

/** One board's machines that joined, by the credential each connects with. */
export const machinesOf = (integrations: Pick<Integrations, "fleet">): Map<string, DeviceMachine> =>
  new Map(
    integrations.fleet
      .list()
      .machines.flatMap(({ id, name, connection, lastSeenAt, routes }) =>
        routes.flatMap((r) =>
          r.kind === "socket"
            ? [[r.deviceId, { id, name, online: connection === "connected", lastSeenAt }] as const]
            : [],
        ),
      ),
  );

/**
 * The server's machines for Devices, from every board's list: each board keeps a row of its own for a machine, and
 * the row of a board that last heard of it earlier, or is archived, is stale. Whether one is online is the shared
 * connection's, never a board's row; it was last seen when any board last heard from it. `boards` lists the boards
 * that run first, so their name for it (and the rest of their row, the board it came from too) wins over an archived
 * one's.
 */
export const serverMachines = <M extends DeviceMachine>(
  boards: ReadonlyArray<Map<string, M>>,
  connected: (deviceId: string) => boolean,
): Map<string, M> => {
  const merged = new Map<string, M>();
  for (const board of boards) {
    for (const [device, machine] of board) {
      const seen = merged.get(device);
      const lastSeenAt =
        seen?.lastSeenAt && (!machine.lastSeenAt || seen.lastSeenAt > machine.lastSeenAt)
          ? seen.lastSeenAt
          : machine.lastSeenAt;
      merged.set(device, { ...(seen ?? machine), lastSeenAt, online: connected(device) });
    }
  }
  return merged;
};

/**
 * Who `GET /api/session` says is calling: a board's, and an unavailable board's too (boards/front.ts). This answer is an
 * agent's first use, if it had none, and the guard ends its limit right after: so it says the limit is gone (m44).
 */
export function sessionOf(c: Context, config: Pick<AppContext["config"], "signIn">): SessionInfo {
  const device = deviceOf(c)!;
  const agent = device.kind === "client" || device.kind === "connector";
  return {
    device: agent ? { ...device, expiresAt: null } : device,
    owner: device.kind === "browser",
    local: isLocalOwner(device),
    signIn: config.signIn?.provider.kind ?? null,
  };
}

/**
 * The credentials Cortex has handed out. No tool gives one, and only its signed-in owner manages them. Registered only
 * on Cortex: a runner hands out none.
 */
export function registerDeviceRoutes(
  app: Hono,
  { config, devices, machines, credentialRevoked, trustOf, redirectOf, passkeys, refusal, revoked }: DeviceRoutes,
): void {
  // Reading them is fine; a change would be lost, or a revoked credential would stay good where the server runs.
  const unchanged: MiddlewareHandler = async (c, next) => {
    const change = c.req.method === "DELETE" ? "revoke" : "other";
    const why = c.req.method === "GET" || c.req.method === "HEAD" ? null : (refusal?.(change) ?? null);
    if (why) return errorResponse(c, new AppError("CONFLICT", why));
    await next();
    // Only one that was made counts: a revoke refused (no such device, say) changed nothing.
    if (change === "revoke" && c.res.status < 300) revoked?.();
  };

  app.get(
    SESSION_PATH,
    handle((c) => c.json(sessionOf(c, config))),
  );
  // Covers the path itself too, and whatever is added under it.
  app.use(`${DEVICES_PATH}/*`, ownerOnly);
  app.use(`${DEVICES_PATH}/*`, unchanged);
  app.post(
    SIGN_OUT_OTHERS_PATH,
    handle((c) => {
      // Never null behind `ownerOnly`: it let a browser through.
      const signedOut = devices.signOutOthers(deviceOf(c)!.id);
      return c.json({ signedOut: signedOut.length } satisfies SignOutOthersResult);
    }),
  );
  // Added on the passkey page, which the ceremony needs; listed, renamed and revoked here.
  if (config.signIn?.provider.kind === "passkey") {
    app.use(`${PASSKEYS_PATH}/*`, ownerOnly);
    app.use(`${PASSKEYS_PATH}/*`, unchanged);
    app.get(
      PASSKEYS_PATH,
      handle((c) => c.json({ passkeys: passkeys.list() } satisfies PasskeyList)),
    );
    app.patch(
      `${PASSKEYS_PATH}/:id`,
      handle(async (c) => c.json(passkeys.rename(idParam(c), (await parseBody(c, RenamePasskeyInput)).name))),
    );
    app.delete(
      `${PASSKEYS_PATH}/:id`,
      handle((c) => {
        passkeys.revoke(idParam(c));
        return noContent(c);
      }),
    );
  }
  app.get(
    DEVICES_PATH,
    handle((c) => {
      const joined = machines();
      const listed = devices.list().map((device) => {
        const redirect = device.kind === "connector" ? redirectOf(device.id) : null;
        return {
          ...device,
          machine: joined.get(device.id) ?? null,
          app: redirect === null ? null : { returnsTo: returnHost(redirect) },
          trust: device.kind === "runner" ? trustOf(device.id) : null,
        };
      });
      return c.json({ devices: listed, current: deviceOf(c)?.id ?? null } satisfies DeviceList);
    }),
  );
  app.post(
    DEVICES_PATH,
    handle(async (c) => {
      const input = await parseBody(c, AddDeviceInput);
      const added = devices.add(input);
      // The one response that carries the token; nothing may keep it.
      c.header("cache-control", "no-store");
      return c.json(added satisfies AddDeviceResult, 201);
    }),
  );
  app.patch(
    `${DEVICES_PATH}/:id`,
    handle(async (c) => c.json(devices.rename(idParam(c), (await parseBody(c, RenameDeviceInput)).name))),
  );
  app.delete(
    `${DEVICES_PATH}/:id`,
    handle((c) => {
      const id = idParam(c);
      devices.revoke(id);
      credentialRevoked(id);
      return noContent(c);
    }),
  );
}
