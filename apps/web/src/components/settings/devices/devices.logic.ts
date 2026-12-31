// What the Sign-in & devices page says of each device of the server, and of a credential just made
// (docs/features/cortex.md#the-devices-page).
import {
  BRAND,
  OFFERED_PROVIDERS,
  PROVIDERS,
  SERVER_LAUNCHER_NAME,
  type Device,
  type DeviceList,
  type ListedDevice,
  type McpSetup,
  type Passkey,
  type ProviderId,
  type SignInKind,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { countdown } from "../fleet/joinMachine.logic";

/**
 * A new credential of an agent or a machine that nothing has used yet. It stops working when its time is up. A command
 * line's key also has a day it ends, which each use moves on.
 */
export const isWaiting = (device: Pick<Device, "kind" | "expiresAt">): boolean =>
  device.kind !== "browser" && device.kind !== "cli" && device.expiresAt !== null;

export interface DeviceGroups {
  /** Where the owner is signed in: this browser first, then the ones used last. */
  browsers: ListedDevice[];
  /** The browsers that ask to manage Cortex, the first to ask first. They are listed once they are answered. */
  asking: ListedDevice[];
  /** The computers the owner signed the command line in on, the ones used last first. */
  commandLines: ListedDevice[];
  /** What was let in to use the boards for the owner: apps that signed in, and what has a key. */
  apps: ListedDevice[];
  /** Machine credentials no machine has joined with yet: a joined machine is listed in the Fleet alone. */
  machines: ListedDevice[];
}

const lastUsed = (d: ListedDevice): string => d.lastUsedAt ?? d.createdAt;

export function deviceGroups({ devices, current }: Pick<DeviceList, "devices" | "current">): DeviceGroups {
  const signedIn = devices.filter((d) => d.kind === "browser");
  const here = (d: ListedDevice) => Number(d.id === current);
  return {
    browsers: signedIn
      .filter((d) => d.askedAt === null)
      .toSorted((a, b) => here(b) - here(a) || lastUsed(b).localeCompare(lastUsed(a))),
    asking: signedIn
      .filter((d) => d.askedAt !== null)
      .toSorted((a, b) => a.askedAt!.localeCompare(b.askedAt!) || a.id.localeCompare(b.id)),
    commandLines: devices
      .filter((d) => d.kind === "cli")
      .toSorted((a, b) => lastUsed(b).localeCompare(lastUsed(a)) || a.id.localeCompare(b.id)),
    apps: devices.filter((d) => d.kind === "client" || d.kind === "connector"),
    machines: devices.filter((d) => d.kind === "runner" && d.machine === null),
  };
}

/** How many places the owner is signed in, a device that asks to manage Cortex too, and how many besides this one. */
export function signedInCounts(
  { browsers, asking }: Pick<DeviceGroups, "browsers" | "asking">,
  current: string | null,
): { all: number; others: number } {
  const places = [...browsers, ...asking];
  return { all: places.length, others: places.filter((d) => d.id !== current).length };
}

/** How many places of a longer list show at first. */
const FEW = 5;

/** The rows on show, and how many are left out until they are asked for. */
export function shortList<T>(rows: readonly T[], all: boolean): { shown: readonly T[]; more: number } {
  return { shown: all ? rows : rows.slice(0, FEW), more: Math.max(0, rows.length - FEW) };
}

export type DeviceIcon = "app" | "phone" | "browser" | "connected" | "key";

/** What a device looks like in the list. A browser says of itself only what the server named it after. */
export function deviceIcon(device: Pick<ListedDevice, "kind" | "name" | "app" | "appOf">): DeviceIcon {
  if (device.kind !== "browser") return device.app ? "connected" : "key";
  if (device.appOf !== null || / app on /i.test(device.name)) return "app";
  return /phone|iPad|Android|Pixel|Galaxy/i.test(device.name) ? "phone" : "browser";
}

/** "14 Dec 2026", in the browser's own way of writing it. */
export const dayLabel = (iso: string, locale?: string): string =>
  new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });

export interface DeviceView {
  tag: { tone: "info" | "warning" | "outline"; label: string } | null;
  /** What is known of it, in a line. */
  line: string;
}

const HERE = { tone: "info", label: "You're here" } as const;
const CANT_MANAGE = { tone: "outline", label: "Can't manage" } as const;
const APPROVES = { tone: "info", label: "Can approve tasks" } as const;

const used = (device: Pick<Device, "lastUsedAt">): string =>
  device.lastUsedAt ? `Last used ${formatRelativeTimeLabel(device.lastUsedAt)}` : "Not used yet";

export function deviceView(device: ListedDevice, current: string | null, now: Date, locale?: string): DeviceView {
  if (device.kind === "browser") {
    if (device.id === current) return { tag: HERE, line: "Active now" };
    return { tag: device.canManage ? null : CANT_MANAGE, line: used(device) };
  }
  if (device.kind === "cli") {
    const ends = device.expiresAt ? ` · Ends ${dayLabel(device.expiresAt, locale)} unless it's used` : "";
    return { tag: null, line: `${used(device)}${ends}` };
  }
  if (device.app) {
    // Its name is the app's own word: where the sign-in sent the owner back to is what says which app it is.
    return { tag: APPROVES, line: `Signed in from ${device.app.returnsTo} · ${used(device)}` };
  }
  const unused = { tone: "warning", label: device.kind === "runner" ? "Not joined yet" : "Not used yet" } as const;
  if (device.expiresAt !== null) return { tag: unused, line: `Stops working in ${countdown(device.expiresAt, now)}` };
  // Made before there was a time limit, a credential can be unused for good.
  if (device.kind === "runner" || device.lastUsedAt === null) {
    return { tag: unused, line: `Added ${dayLabel(device.createdAt, locale)}` };
  }
  return { tag: device.kind === "connector" ? APPROVES : null, line: `Uses a key · ${used(device)}` };
}

export interface Question {
  title: string;
  text: string;
  confirm: string;
}

/** What letting go of a device does, asked before it is done. `othersManage`: another than `current` can manage Cortex. */
export function revokeQuestion(device: ListedDevice, current: string | null, othersManage: boolean): Question {
  if (device.kind === "browser") {
    const here = device.id === current;
    // The page is for a device that can manage Cortex, so only this one can be the last that does.
    const last = here && !othersManage;
    return {
      title: here ? "Sign out here?" : `Sign out ${device.name}?`,
      text: [
        here ? "You'll have to sign in again." : "It stops working there at once, until you sign in again.",
        last ? "No other device can manage Cortex: the next browser to sign in can." : null,
      ]
        .filter(Boolean)
        .join(" "),
      confirm: "Sign out",
    };
  }
  if (device.kind === "cli") {
    return {
      title: `Sign out the command line on ${device.name}?`,
      text: `Its key stops working at once. To use it there again, run ${BRAND.id} login.`,
      confirm: "Sign out",
    };
  }
  if (device.kind === "runner") {
    return {
      title: `Remove ${device.name}?`,
      text: "No machine has joined with this credential, and none can after this.",
      confirm: "Remove",
    };
  }
  return {
    title: `Disconnect ${device.name}?`,
    text: "It loses every board at once. To use it again, connect it again.",
    confirm: "Disconnect",
  };
}

export const signOutOthersQuestion = (others: number): Question => ({
  title: "Sign out everywhere else?",
  text: `${others} other ${others === 1 ? "place is" : "places are"} signed out. Connected apps, command lines and machines stay connected.`,
  confirm: "Sign out",
});

export const removePasskeyQuestion = (name: string): Question => ({
  title: `Remove ${name}?`,
  text: "You can't sign in with it any more. Anywhere you're signed in stays signed in.",
  confirm: "Remove",
});

export type CredentialStep = "waiting" | "connected" | "expired" | "gone";

/** What became of a credential just made, going by the list. Until that has been read there is nothing to go by. */
export function credentialStep(made: Device, list: DeviceList | undefined, now: Date): CredentialStep {
  if (!list) return "waiting";
  const listed = list.devices.find((d) => d.id === made.id);
  // The server's clock decides when the time is up: until it drops the device, the countdown stands at 0:00.
  if (listed) return isWaiting(listed) ? "waiting" : "connected";
  return made.expiresAt !== null && made.expiresAt <= now.toISOString() ? "expired" : "gone";
}

export interface AgentSetup extends McpSetup {
  provider: ProviderId;
  label: string;
}

/** How each agent app the board offers is given this board's MCP server, with the credential in it. */
export const agentSetups = (name: string, origin: string, token: string): AgentSetup[] =>
  OFFERED_PROVIDERS.flatMap((provider) => {
    const { label, mcpWithCredential } = PROVIDERS[provider];
    return mcpWithCredential ? [{ provider, label, ...mcpWithCredential(name, `${origin}/mcp`, token) }] : [];
  });

/** The file the credential is saved in for `connect`, which takes one from standard input only. */
export const CREDENTIAL_FILE = "credential.txt";

export const pipedConnectCommand = (origin: string): string =>
  `${SERVER_LAUNCHER_NAME} connect ${origin} < ${CREDENTIAL_FILE}`;

/** What a passkey's row says of it. */
export const passkeyLine = (passkey: Passkey): string => used(passkey);

export interface SignInView {
  title: string;
  text: string;
}

/** How the owner signs in to this server, said in a line. Passkeys have a list of their own instead. */
export function signInView(
  kind: Exclude<SignInKind, "passkey">,
  { signInAs = null, signInAt = null }: Partial<Pick<DeviceList, "signInAs" | "signInAt">> = {},
): SignInView {
  const as = signInAs ? `You sign in as ${signInAs}` : "You sign in with your account there";
  switch (kind) {
    case "local":
      return { title: "This computer", text: "Anyone on this computer is you. Other computers need a credential." };
    case "tailscale":
      return { title: "Tailscale", text: `${as}, from your own tailnet.` };
    case "oidc":
      return { title: signInAt ?? "OpenID Connect", text: `${as}.` };
    case "workos":
      return { title: "WorkOS", text: `${as}.` };
    case "stand-in":
      return { title: "Stand-in", text: "For trying the server: it checks nothing." };
  }
}
