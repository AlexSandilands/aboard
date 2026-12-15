import { z } from "zod";

// Who may use a board in the cloud (docs/features/cortex.md#sign-in-and-devices, ADR 0026): the one owner, through a
// credential per device that can be revoked by itself.

/** The page that asks the owner to sign in, where a browser without a session is sent; `?returnTo=` is kept. */
export const SIGN_IN_PAGE_PATH = "/auth";
/** Where a browser starts signing in; `?returnTo=/path` brings it back there. */
export const SIGN_IN_PATH = "/auth/sign-in";
/** Where the sign-in service sends the browser back: the path of the redirect URL registered with it. */
export const SIGN_IN_CALLBACK_PATH = "/auth/callback";
/** POST: signs this browser out and revokes its credential. */
export const SIGN_OUT_PATH = "/auth/sign-out";
/** The credential a request came with: who the server takes the caller for. */
export const SESSION_PATH = "/api/session";
/** The owner's devices. Only a signed-in browser may use it. */
export const DEVICES_PATH = "/api/devices";
/** POST: signs out every browser but the one that asks. Agents and machines keep their credentials. */
export const SIGN_OUT_OTHERS_PATH = `${DEVICES_PATH}/sign-out-others`;

// How an assistant app connects by signing in (ADR 0034): OAuth, with this server as its own authorization server.

/** The protected resource's metadata (RFC 9728). The resource's path follows it: `…/mcp`, `…/b/<id>/mcp`. */
export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";
/** The authorization server's metadata (RFC 8414). */
export const AUTHORIZATION_SERVER_PATH = "/.well-known/oauth-authorization-server";
/** Where the app sends the owner's browser to connect. */
export const AUTHORIZE_PATH = "/oauth/authorize";
/** The page that asks the owner to allow the app, after signing in, and where Allow and Cancel are posted. */
export const CONNECT_CONFIRM_PATH = "/oauth/confirm";
/** Where the app trades a code, or renews its access. */
export const TOKEN_PATH = "/oauth/token";
/** Where an app with no metadata document registers itself (RFC 7591). */
export const REGISTER_PATH = "/oauth/register";

/**
 * What an agent app calls a cloud board's MCP server when the board gives it the command: not the name the board on this
 * computer goes by there, as an app can have both.
 */
export const CLOUD_MCP_NAME = "cortex";

/**
 * - `browser`: a browser the owner signed in with. The only kind that may manage devices.
 * - `client`: an app or an agent, which sends its credential as a bearer token. It uses the board, not the devices.
 * - `connector`: the assistant the owner talks to. A `client` that may also pass on their spoken approval of a task.
 * - `runner`: a machine that runs tasks. It opens the machine API only, never the board's.
 */
export const DeviceKind = z.enum(["browser", "client", "connector", "runner"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

export const DeviceName = z.string().trim().min(1).max(80);

export const Device = z.object({
  id: z.string(),
  kind: DeviceKind,
  name: z.string(),
  createdAt: z.string(),
  /** Null until it is first used; then written at most once a minute. */
  lastUsedAt: z.string().nullable(),
  /**
   * When a browser has to sign in again. For the others, when a new credential nobody has used yet stops working; null
   * once it has been used, after which it lasts until it is revoked.
   */
  expiresAt: z.string().nullable(),
});
export type Device = z.infer<typeof Device>;

/** The machine in the Fleet that joined with a `runner` credential. */
export const DeviceMachine = z.object({
  id: z.string(),
  name: z.string(),
  online: z.boolean(),
  /** When it was last heard from. The credential's own `lastUsedAt` is only when it last connected. */
  lastSeenAt: z.string().nullable(),
});
export type DeviceMachine = z.infer<typeof DeviceMachine>;

/**
 * An app that connected by signing in (ADR 0034). Its name is the device's, which the app gave and nothing checked;
 * `returnsTo` is the host its sign-in sent the owner back to, which is what says where it lives.
 */
export const ConnectedApp = z.object({ returnsTo: z.string() });
export type ConnectedApp = z.infer<typeof ConnectedApp>;

/**
 * `machine` is null for the other kinds, and while no machine has joined with it. `app` is null for every device but a
 * `connector` an app made by signing in.
 */
export const ListedDevice = Device.extend({
  machine: DeviceMachine.nullable(),
  app: ConnectedApp.nullable().default(null),
});
export type ListedDevice = z.infer<typeof ListedDevice>;

/** `GET /api/devices`. `current` is the browser that asked; null on a board at home, where nobody signs in. */
export const DeviceList = z.object({ devices: z.array(ListedDevice), current: z.string().nullable() });
export type DeviceList = z.infer<typeof DeviceList>;

/** `POST /api/devices/sign-out-others`: how many browsers were signed out. The one that asked stays in. */
export const SignOutOthersResult = z.object({ signedOut: z.number().int() });
export type SignOutOthersResult = z.infer<typeof SignOutOthersResult>;

/** `POST /api/devices`. A browser gets its credential by signing in, never here. */
export const AddDeviceInput = z.object({ kind: DeviceKind.exclude(["browser"]), name: DeviceName });
export type AddDeviceInput = z.infer<typeof AddDeviceInput>;

/** The one response that carries the token: the server keeps only its hash. */
export const AddDeviceResult = z.object({ device: Device, token: z.string() });
export type AddDeviceResult = z.infer<typeof AddDeviceResult>;

export const RenameDeviceInput = z.object({ name: DeviceName });
export type RenameDeviceInput = z.infer<typeof RenameDeviceInput>;

/** `GET /api/session`. `owner`: whether this credential may manage devices. */
export const SessionInfo = z.object({ device: Device, owner: z.boolean() });
export type SessionInfo = z.infer<typeof SessionInfo>;
