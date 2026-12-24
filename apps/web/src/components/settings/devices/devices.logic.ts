// What the Sign-in & devices page says of each device of the server, and of a credential just made
// (docs/features/cortex.md#the-devices-page).
import {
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

/** A new credential of an agent or a machine that nothing has used yet. It stops working when its time is up. */
export const isWaiting = (device: Pick<Device, "kind" | "expiresAt">): boolean =>
  device.kind !== "browser" && device.expiresAt !== null;

export interface DeviceGroups {
  /** This browser first. */
  browsers: ListedDevice[];
  agents: ListedDevice[];
  /** Machine credentials no machine has joined with yet: a joined machine is listed in the Fleet alone. */
  machines: ListedDevice[];
}

export function deviceGroups({ devices, current }: DeviceList): DeviceGroups {
  const browsers = devices.filter((d) => d.kind === "browser");
  return {
    browsers: [...browsers.filter((d) => d.id === current), ...browsers.filter((d) => d.id !== current)],
    agents: devices.filter((d) => d.kind === "client" || d.kind === "connector"),
    machines: devices.filter((d) => d.kind === "runner" && d.machine === null),
  };
}

/** "14 Dec 2026", in the browser's own way of writing it. */
export const dayLabel = (iso: string, locale?: string): string =>
  new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });

export interface DeviceView {
  name: string;
  badge: { tone: "info" | "warning"; label: string } | null;
  /** What is known of it, each part a short phrase. */
  facts: string[];
}

export function deviceView(device: ListedDevice, current: string | null, now: Date, locale?: string): DeviceView {
  const added = `Added ${dayLabel(device.createdAt, locale)}`;
  const used = device.lastUsedAt ? [`Last used ${formatRelativeTimeLabel(device.lastUsedAt)}`] : [];
  if (device.app) {
    // Its name is the app's own word: where the sign-in sent the owner back to is what says which app it is.
    return {
      name: device.name,
      badge: { tone: "info", label: "Can approve tasks" },
      facts: [`Connected app, name not checked`, `Returns to ${device.app.returnsTo}`, ...used, added],
    };
  }
  if (device.kind === "browser") {
    return {
      name: device.name,
      badge: device.id === current ? { tone: "info", label: "This browser" } : null,
      facts: [...used, ...(device.expiresAt ? [`Signed in until ${dayLabel(device.expiresAt, locale)}`] : [])],
    };
  }
  const unused = { tone: "warning", label: device.kind === "runner" ? "Not joined yet" : "Not used yet" } as const;
  if (device.expiresAt !== null) {
    const left = `Stops working in ${countdown(device.expiresAt, now)}`;
    return { name: device.name, badge: unused, facts: [left] };
  }
  // Made before there was a time limit, a credential can be unused for good.
  if (device.kind === "runner" || device.lastUsedAt === null) {
    return { name: device.name, badge: unused, facts: [added] };
  }
  return {
    name: device.name,
    badge: device.kind === "connector" ? { tone: "info", label: "Can approve tasks" } : null,
    facts: [...used, added],
  };
}

export interface RevokeQuestion {
  title: string;
  text: string;
  confirm: string;
}

/** What revoking the device does, asked before it is done. */
export function revokeQuestion(device: ListedDevice, current: string | null): RevokeQuestion {
  if (device.id === current) {
    return {
      title: "Sign this browser out?",
      text: "You are signed out here at once, and have to sign in again.",
      confirm: "Sign out",
    };
  }
  if (device.kind === "browser") {
    return {
      title: `Sign ${device.name} out?`,
      text: "It stops working there at once, until you sign in again.",
      confirm: "Sign out",
    };
  }
  if (device.app) {
    return {
      title: `Disconnect ${device.name}?`,
      text: "Its access ends at once and can't be renewed. To use it again, connect it again from the app, which signs you in.",
      confirm: "Disconnect",
    };
  }
  return {
    title: `Revoke ${device.name}?`,
    text:
      device.kind === "runner"
        ? "No machine has joined with this credential, and none can after this."
        : "It loses every board on this server from its next request. To let it back in, add it again.",
    confirm: "Revoke",
  };
}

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
export const passkeyFacts = (passkey: Passkey, locale?: string): string[] => [
  `Added ${dayLabel(passkey.createdAt, locale)}`,
  passkey.lastUsedAt ? `Last used ${formatRelativeTimeLabel(passkey.lastUsedAt)}` : "Not used yet",
];

export interface SignInView {
  title: string;
  text: string;
}

/** How the owner signs in to this server, said in a line, for the top of the Sign-in & devices page. */
export function signInView(kind: SignInKind): SignInView {
  switch (kind) {
    case "local":
      return {
        title: "This computer",
        text: "Anyone on this computer is you. Other computers need a credential.",
      };
    case "tailscale":
      return {
        title: "Tailscale",
        text: "Your tailnet login.",
      };
    case "oidc":
      return {
        title: "OpenID Connect",
        text: "Your identity provider, with your verified email.",
      };
    case "passkey":
      return {
        title: "Passkeys",
        text: "One of your passkeys.",
      };
    case "workos":
      return {
        title: "WorkOS",
        text: "WorkOS, with your verified email.",
      };
    case "stand-in":
      return {
        title: "Stand-in",
        text: "For trying the server: it checks nothing.",
      };
  }
}
