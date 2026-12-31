import { z } from "zod";
import { CommandRun } from "../commands/runs.ts";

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
/** The passkey sign-in: GET the page that asks the browser for one of the owner's passkeys, POST what it answered. */
export const PASSKEY_PATH = "/auth/passkey";
/** POST: fresh options to sign in with, as JSON, for a passkey page whose own have run out or been replaced. */
export const PASSKEY_OPTIONS_PATH = "/auth/passkey/options";
/** GET the page that adds a passkey, POST the new one: signed in, or with a setup link's code (ADR 0041). */
export const PASSKEY_NEW_PATH = "/auth/passkey/new";
/** POST: the options for a new passkey, as JSON, with a challenge kept in a cookie of this browser's. */
export const PASSKEY_NEW_OPTIONS_PATH = "/auth/passkey/new/options";
/** The one script the passkey pages run, this server's own. */
export const PASSKEY_SCRIPT_PATH = "/auth/passkey.js";

/**
 * How the owner of a Cortex signs in, chosen by `SIGN_IN` when it starts (docs/features/cortex.md#sign-in-and-devices).
 * `stand-in` is for tests and the sandbox.
 */
export const SignInKind = z.enum(["local", "tailscale", "oidc", "passkey", "workos", "stand-in"]);
export type SignInKind = z.infer<typeof SignInKind>;

/** The credential a request came with: who the server takes the caller for. */
export const SESSION_PATH = "/api/session";
/** The owner's devices. Only a signed-in browser may use it. */
export const DEVICES_PATH = "/api/devices";
/** PUT `SetCanManageInput`: gives a device "Can manage Cortex" (ADR 0051), or takes it away. */
export const canManagePath = (id: string): string => `${DEVICES_PATH}/${encodeURIComponent(id)}/can-manage`;
/** DELETE: Not now, the answer to a device that asks to manage Cortex. It may ask again. */
export const manageAskPath = (id: string): string => `${DEVICES_PATH}/${encodeURIComponent(id)}/ask`;
/** POST: this browser asks to manage Cortex. DELETE: it takes that back. Any signed-in browser may. */
export const MANAGE_ASK_PATH = `${SESSION_PATH}/ask`;
/** POST: signs out every browser but the one that asks. Agents and machines keep their credentials. */
export const SIGN_OUT_OTHERS_PATH = `${DEVICES_PATH}/sign-out-others`;

// How an assistant app connects by signing in (ADR 0035): OAuth, with this server as its own authorization server.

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
 * - `browser`: a browser the owner signed in with, or the desktop app. The only kind that can manage Cortex, once allowed.
 * - `client`: an app or an agent, which sends its credential as a bearer token. It uses the board, not the devices.
 * - `connector`: the assistant the owner talks to. A `client` that may also pass on their spoken approval of a task.
 * - `runner`: a machine that runs tasks. It opens the machine API only, never the board's.
 * - `cli`: a computer the owner signed the command line in on (ADR 0061). It opens the commands only, as the owner.
 */
export const DeviceKind = z.enum(["browser", "client", "connector", "runner", "cli"]);
export type DeviceKind = z.infer<typeof DeviceKind>;

export const DeviceName = z.string().trim().min(1).max(80);

/**
 * How far the owner trusts a machine's agents (ADR 0046), kept on the machine's `runner` credential, so revoking it or
 * joining again starts over at `ask`, and a new name changes nothing.
 *
 * - `ask`: the tasks its agents make wait for the owner's approval.
 * - `trusted`: approved at once, in Backlog: the owner moves them to Planned, which is when Sail may start them.
 * - `full`: approved at once, where they would go anyway. Sail starts one once it is flagged, which agents do only when
 *   told to.
 */
export const MachineTrust = z.enum(["ask", "trusted", "full"]);
export type MachineTrust = z.infer<typeof MachineTrust>;

/** A machine's trust as a call it passes on carries it: `self` is this computer's runner on a `local` Cortex, the owner. */
export const CallerTrust = z.enum(["ask", "trusted", "full", "self"]);
export type CallerTrust = z.infer<typeof CallerTrust>;

/** `PUT /api/fleet/:id/trust`. Only the owner, signed in, changes it. */
export const SetMachineTrustInput = z.object({ trust: MachineTrust });
export type SetMachineTrustInput = z.infer<typeof SetMachineTrustInput>;

/**
 * `PUT /api/fleet/:id/pass-on-yes`: whether agents on the machine may record the owner's yes to a task (ADR 0056). On its
 * credential, as its trust is, so joining again starts with it off. Only the owner, signed in, changes it.
 */
export const SetPassesOnYesInput = z.object({ passesOnYes: z.boolean() });
export type SetPassesOnYesInput = z.infer<typeof SetPassesOnYesInput>;

/** Whether trust `to` gives less than `from`: the approvals `from` gave and `to` wouldn't are cancelled. */
export const trustRank = (trust: CallerTrust): number => ["ask", "trusted", "full", "self"].indexOf(trust);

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
  /**
   * Whether it can manage Cortex (ADR 0051): its machines, devices, boards, backups and Sail. A `browser`'s only, and off
   * for a new one until the owner allows it.
   */
  canManage: z.boolean().default(false),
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
 * An app that connected by signing in (ADR 0035). Its name is the device's, which the app gave and nothing checked;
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
  /** A `runner` credential's trust (ADR 0046); null for the other kinds. */
  trust: CallerTrust.nullable().default(null),
  /** When a `browser` that can't manage Cortex asked to; null while it doesn't ask. */
  askedAt: z.string().nullable().default(null),
  /** The instance id of the runner this desktop app says it is beside. The app's own word: nothing checked it. */
  appOf: z.string().nullable().default(null),
});
export type ListedDevice = z.infer<typeof ListedDevice>;

/**
 * `GET /api/devices`. `current` is the browser that asked; null when nobody signed in (`local` sign-in). `signInAs` is the
 * address the owner signs in with, and `signInAt` the OpenID Connect provider's host; null where there is none.
 * `othersManage`: another browser than `current` can manage Cortex. The rows don't say: one signed in with an earlier
 * sign-in setup keeps its permission, but can't come back to use it.
 */
export const DeviceList = z.object({
  devices: z.array(ListedDevice),
  current: z.string().nullable(),
  othersManage: z.boolean().default(true),
  signInAs: z.string().nullable().default(null),
  signInAt: z.string().nullable().default(null),
});
export type DeviceList = z.infer<typeof DeviceList>;

/** `POST /api/devices/sign-out-others`: how many browsers were signed out. The one that asked stays in. */
export const SignOutOthersResult = z.object({ signedOut: z.number().int() });
export type SignOutOthersResult = z.infer<typeof SignOutOthersResult>;

/** `POST /api/devices`. A browser gets its credential by signing in, and so does the command line: never here. */
export const AddDeviceInput = z.object({ kind: DeviceKind.exclude(["browser", "cli"]), name: DeviceName });
export type AddDeviceInput = z.infer<typeof AddDeviceInput>;

/** The one response that carries the token: the server keeps only its hash. */
export const AddDeviceResult = z.object({ device: Device, token: z.string() });
export type AddDeviceResult = z.infer<typeof AddDeviceResult>;

export const RenameDeviceInput = z.object({ name: DeviceName });
export type RenameDeviceInput = z.infer<typeof RenameDeviceInput>;

/** A device that asks to manage Cortex, as the ones that can answer it are told. */
export const ManageAsk = z.object({ id: z.string(), name: z.string(), signedInAt: z.string(), askedAt: z.string() });
export type ManageAsk = z.infer<typeof ManageAsk>;

/** `PUT canManagePath(id)`. Only a device that can manage Cortex itself may, and never the last one's off. */
export const SetCanManageInput = z.object({ canManage: z.boolean() });
export type SetCanManageInput = z.infer<typeof SetCanManageInput>;

/**
 * `GET /api/session`. `owner`: whether this is the owner at a browser, not a program. `local`: let in for being on the server's own
 * computer, with no sign-in to leave (ADR 0041).
 */
export const SessionInfo = z.object({
  device: Device,
  owner: z.boolean(),
  local: z.boolean().default(false),
  /** How the owner signs in to this server. Null from a server older than the choice. */
  signIn: SignInKind.nullable().default(null),
  /** Whether other computers reach this server. With `local` sign-in too, each needs a credential of its own. */
  network: z.boolean().default(false),
  /** Whether this device can manage Cortex (ADR 0051), as it is now. */
  canManage: z.boolean().default(false),
  /** When this browser asked to; null while it doesn't ask. */
  askedAt: z.string().nullable().default(null),
  /** Whether any signed-in device can. While none can, the next browser to sign in gets it. */
  managed: z.boolean().default(true),
  /** Who asks, for a device that can answer; empty for every other. */
  asks: z.array(ManageAsk).default([]),
  /** The commands that wait for a yes (ADR 0061), for a device that can give it; empty for every other. */
  commandAsks: z.array(CommandRun).default([]),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

/** The owner's passkeys, on a Cortex that signs in with them. Only a signed-in browser may use it. */
export const PASSKEYS_PATH = "/api/passkeys";

/** One of the owner's passkeys. The server keeps its public key only; the private key never leaves the authenticator. */
export const Passkey = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  /** Null until it is first used to sign in. */
  lastUsedAt: z.string().nullable(),
});
export type Passkey = z.infer<typeof Passkey>;

export const PasskeyList = z.object({ passkeys: z.array(Passkey) });
export type PasskeyList = z.infer<typeof PasskeyList>;

export const RenamePasskeyInput = z.object({ name: DeviceName });
export type RenamePasskeyInput = z.infer<typeof RenamePasskeyInput>;

// The desktop app signs in through the browser (ADR 0036): it makes a secret, opens the browser at `APP_SIGN_IN_PATH`
// with the secret's hash, and listens on this computer for the answer. The owner, signed in there, says yes; the browser
// is sent to `http://127.0.0.1:<port>/` with a one-minute code, which the app trades with the secret for a session.

/** GET: the question to the owner. POST: their answer. */
export const APP_SIGN_IN_PATH = "/auth/app";
/** POST `AppSignInExchange`: the code and the secret, for the app's session (`AppSignInSession`). */
export const APP_SIGN_IN_TOKEN_PATH = "/auth/app/token";
/** How long a code lasts once the owner said yes: the app is listening, so it is traded at once. */
export const APP_SIGN_IN_CODE_MS = 60_000;

/** A secret's hash as the app sends it: SHA-256, base64url. The secret itself is 32 random bytes, base64url too. */
const Base64Url43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The query of `GET APP_SIGN_IN_PATH`, and the fields of its form. */
export const AppSignInRequest = z.object({
  challenge: Base64Url43,
  /** Where the app listens on 127.0.0.1. Only that address is ever sent to. */
  port: z.coerce.number().int().min(1024).max(65_535),
  /** Echoed back to the app, which ignores an answer to a request it didn't make. */
  state: Base64Url43,
  /** The computer's name, which the session is named after. */
  computer: z.string().trim().min(1).max(60),
  /**
   * The instance id of the runner beside the app, so that machine's page can show this device. The app's own word: it
   * opens nothing, and the page names the device it is about.
   */
  runner: z.string().trim().min(1).max(100).optional(),
});
export type AppSignInRequest = z.infer<typeof AppSignInRequest>;

export const AppSignInExchange = z.object({ code: z.string().min(1).max(100), secret: Base64Url43 });
export type AppSignInExchange = z.infer<typeof AppSignInExchange>;

/** The app's session: the cookie it sets in its own window, as the server would have set it. */
export const AppSignInSession = z.object({
  cookie: z.object({ name: z.string(), value: z.string(), expiresAt: z.string() }),
  device: z.object({ id: z.string(), name: z.string() }),
});
export type AppSignInSession = z.infer<typeof AppSignInSession>;

/** What the app's session is called among the owner's devices. */
export const appDeviceName = (app: string, computer: string): string => `${app} app on ${computer}`.slice(0, 80);
