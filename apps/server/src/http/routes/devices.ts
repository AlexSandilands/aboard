import type { DevicesChange } from "../../serverMoves/index.ts";
import {
  type CallerTrust,
  type CommandRun,
  AddDeviceInput,
  DEVICES_PATH,
  MANAGE_ASK_PATH,
  PASSKEYS_PATH,
  RenameDeviceInput,
  RenamePasskeyInput,
  SESSION_PATH,
  SIGN_OUT_OTHERS_PATH,
  SetCanManageInput,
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
import type { DevicesService } from "../../services/access/devices.ts";
import type { PasskeysService } from "../../services/access/passkeys.ts";
import { canManage, deviceOf, isLocalOwner } from "../caller.ts";
import { ownerOnly, ownerOnlyTo } from "../publicGuard.ts";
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
  /** The commands that wait for the owner's yes (ADR 0061). */
  commandAsks: () => CommandRun[];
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

/**
 * Who `GET /api/session` says is calling: a board's, and an unavailable board's too (boards/front.ts). This answer is an
 * agent's first use, if it had none, and the guard ends its limit right after: so it says the limit is gone (m44).
 */
export function sessionOf(
  c: Context,
  config: Pick<AppContext["config"], "signIn" | "bind">,
  devices: Pick<DevicesService, "managed" | "asks">,
  /** The commands that wait for the owner's yes. */
  commandAsks: () => CommandRun[],
): SessionInfo {
  const device = deviceOf(c)!;
  const manages = canManage(c);
  const asks = device.kind === "browser" ? devices.asks() : [];
  const agent = device.kind === "client" || device.kind === "connector";
  return {
    device: agent ? { ...device, expiresAt: null } : device,
    owner: device.kind === "browser",
    local: isLocalOwner(device),
    signIn: config.signIn?.provider.kind ?? null,
    network: config.bind !== "loopback",
    canManage: manages,
    askedAt: asks.find((ask) => ask.id === device.id)?.askedAt ?? null,
    managed: isLocalOwner(device) || devices.managed(),
    // For the ones who can answer: another device's name is the devices page's, which is theirs alone.
    asks: manages ? asks : [],
    commandAsks: manages ? commandAsks() : [],
  };
}

/**
 * The credentials Cortex has handed out. No tool gives one, and only its signed-in owner manages them. Registered only
 * on Cortex: a runner hands out none.
 */
export function registerDeviceRoutes(
  app: Hono,
  {
    config,
    devices,
    machines,
    credentialRevoked,
    trustOf,
    redirectOf,
    passkeys,
    commandAsks,
    refusal,
    revoked,
  }: DeviceRoutes,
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
    handle((c) => c.json(sessionOf(c, config, devices, commandAsks))),
  );
  // Asking is for the owner's browser that can't manage Cortex (ADR 0051), so it isn't under the closed paths. It asks for
  // itself alone: an answer is a device's that can (below).
  const askOnly = ownerOnlyTo("ask to manage Cortex");
  app.use(MANAGE_ASK_PATH, askOnly);
  app.post(
    MANAGE_ASK_PATH,
    handle((c) => {
      const device = deviceOf(c)!;
      if (!isLocalOwner(device)) devices.ask(device.id);
      return noContent(c);
    }),
  );
  app.delete(
    MANAGE_ASK_PATH,
    handle((c) => {
      devices.endAsk(deviceOf(c)!.id);
      return noContent(c);
    }),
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
      const asks = new Map(devices.asks().map((ask) => [ask.id, ask.askedAt]));
      const apps = devices.appsOf();
      const listed = devices.list().map((device) => {
        const redirect = device.kind === "connector" ? redirectOf(device.id) : null;
        return {
          ...device,
          machine: joined.get(device.id) ?? null,
          app: redirect === null ? null : { returnsTo: returnHost(redirect) },
          trust: device.kind === "runner" ? trustOf(device.id) : null,
          askedAt: asks.get(device.id) ?? null,
          appOf: apps.get(device.id) ?? null,
        };
      });
      const provider = config.signIn?.provider;
      return c.json({
        devices: listed,
        current: deviceOf(c)?.id ?? null,
        othersManage: devices.managed(deviceOf(c)?.id),
        signInAs: config.signIn?.ownerEmail || null,
        signInAt: provider?.kind === "oidc" ? new URL(provider.issuer).host : null,
      } satisfies DeviceList);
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
  // Behind the guard's check that the one who answers can manage Cortex itself, as it is at this request.
  app.put(
    `${DEVICES_PATH}/:id/can-manage`,
    handle(async (c) => {
      const { canManage: on } = await parseBody(c, SetCanManageInput);
      return c.json(devices.setCanManage(idParam(c), on));
    }),
  );
  app.delete(
    `${DEVICES_PATH}/:id/ask`,
    handle((c) => {
      devices.endAsk(idParam(c));
      return noContent(c);
    }),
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
