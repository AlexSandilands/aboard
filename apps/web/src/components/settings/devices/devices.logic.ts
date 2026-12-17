// What the Devices page says of each device of the server, and of a credential just made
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
import { trustBadge } from "../fleet/fleet.logic";
import { countdown } from "../fleet/joinMachine.logic";

/** A new credential of an agent or a machine that nothing has used yet. It stops working when its time is up. */
export const isWaiting = (device: Pick<Device, "kind" | "expiresAt">): boolean =>
  device.kind !== "browser" && device.expiresAt !== null;

export interface DeviceGroups {
  /** This browser first. */
  browsers: ListedDevice[];
  agents: ListedDevice[];
  machines: ListedDevice[];
}

export function deviceGroups({ devices, current }: DeviceList): DeviceGroups {
  const browsers = devices.filter((d) => d.kind === "browser");
  return {
    browsers: [...browsers.filter((d) => d.id === current), ...browsers.filter((d) => d.id !== current)],
    agents: devices.filter((d) => d.kind === "client" || d.kind === "connector"),
    machines: devices.filter((d) => d.kind === "runner"),
  };
}

/** "14 Dec 2026", in the browser's own way of writing it. */
export const dayLabel = (iso: string, locale?: string): string =>
  new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });

export interface DeviceView {
  name: string;
  badge: { tone: "info" | "warning"; label: string } | null;
  /** A joined machine's dot; null for everything else. */
  online: boolean | null;
  /** What is known of it, each part a short phrase. */
  facts: string[];
}

export function deviceView(device: ListedDevice, current: string | null, now: Date, locale?: string): DeviceView {
  const added = `Added ${dayLabel(device.createdAt, locale)}`;
  const { machine } = device;
  if (machine) {
    // Not the credential's own last use, which is only when the machine last connected.
    const heard = machine.lastSeenAt ? [`Last contact ${formatRelativeTimeLabel(machine.lastSeenAt)}`] : [];
    return {
      name: machine.name,
      badge: trustBadge(device.trust),
      online: machine.online,
      facts: [machine.online ? "Online" : "Offline", ...heard],
    };
  }
  const used = device.lastUsedAt ? [`Last used ${formatRelativeTimeLabel(device.lastUsedAt)}`] : [];
  if (device.app) {
    // Its name is the app's own word: where the sign-in sent the owner back to is what says which app it is.
    return {
      name: device.name,
      badge: { tone: "info", label: "Can approve tasks" },
      online: null,
      facts: [`Connected app, name not checked`, `Returns to ${device.app.returnsTo}`, ...used, added],
    };
  }
  if (device.kind === "browser") {
    return {
      name: device.name,
      badge: device.id === current ? { tone: "info", label: "This browser" } : null,
      online: null,
      facts: [...used, ...(device.expiresAt ? [`Signed in until ${dayLabel(device.expiresAt, locale)}`] : [])],
    };
  }
  const unused = { tone: "warning", label: device.kind === "runner" ? "Not joined yet" : "Not used yet" } as const;
  if (device.expiresAt !== null) {
    const left = `Stops working in ${countdown(device.expiresAt, now)}`;
    return { name: device.name, badge: unused, online: null, facts: [left] };
  }
  // Made before there was a time limit, a credential can be unused for good.
  if (device.kind === "runner" || device.lastUsedAt === null) {
    return { name: device.name, badge: unused, online: null, facts: [added] };
  }
  return {
    name: device.name,
    badge: device.kind === "connector" ? { tone: "info", label: "Can approve tasks" } : null,
    online: null,
    facts: [...used, added],
  };
}

export interface RevokeQuestion {
  title: string;
  text: string;
  confirm: string;
  /** The machine stays in the Fleet, and is removed there. */
  inFleet: boolean;
}

/** What revoking the device does, asked before it is done. */
export function revokeQuestion(device: ListedDevice, current: string | null): RevokeQuestion {
  if (device.id === current) {
    return {
      title: "Sign this browser out?",
      text: "You are signed out here at once, and have to sign in again to use this board.",
      confirm: "Sign out",
      inFleet: false,
    };
  }
  if (device.kind === "browser") {
    return {
      title: `Sign ${device.name} out?`,
      text: "It stops working there at once, until you sign in again.",
      confirm: "Sign out",
      inFleet: false,
    };
  }
  if (device.machine) {
    const { name } = device.machine;
    // Trust belongs to the credential: a revoked one takes it along, and what it approved waits for the owner again.
    const trust =
      device.trust === "trusted" || device.trust === "full"
        ? ` Its trust goes with the credential: if it joins again it starts at Ask, and the tasks its trust approved that haven't started wait for your approval.`
        : "";
    return {
      title: `Revoke ${name}'s credential?`,
      text: `Its connection ends at once, but agents at work there carry on, and ${name} and its tasks stay in the Fleet. To take it off this board, remove it there instead.${trust}`,
      confirm: "Revoke",
      inFleet: true,
    };
  }
  if (device.app) {
    return {
      title: `Disconnect ${device.name}?`,
      text: "Its access ends at once and can't be renewed. To use it again, connect it again from the app, which signs you in.",
      confirm: "Disconnect",
      inFleet: false,
    };
  }
  return {
    title: `Revoke ${device.name}?`,
    text:
      device.kind === "runner"
        ? "No machine has joined with this credential, and none can after this."
        : "It can't use this board any more, from its next request. To let it back in, add it again and give it the new credential.",
    confirm: "Revoke",
    inFleet: false,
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

/** How the owner signs in to this server, said in a line, for the top of the Devices page. */
export function signInView(kind: SignInKind): SignInView {
  switch (kind) {
    case "local":
      return {
        title: "This computer",
        text: "Whatever opens the board on the computer it runs on is you, with nothing to sign in to. Other computers get in only with a credential.",
      };
    case "tailscale":
      return {
        title: "Tailscale",
        text: "You sign in as your tailnet login, which tailscale serve passes on. Only the owner's login gets in.",
      };
    case "oidc":
      return {
        title: "OpenID Connect",
        text: "You sign in with the provider the server is set up with. Only the owner's verified email address gets in.",
      };
    case "passkey":
      return {
        title: "Passkeys",
        text: "You sign in with one of the passkeys below. The server keeps their public keys, and asks nobody else.",
      };
    case "workos":
      return {
        title: "WorkOS",
        text: "You sign in through WorkOS. Only the owner's verified email address gets in.",
      };
    case "stand-in":
      return {
        title: "Stand-in",
        text: "For trying the server: it checks nothing, and only answers on this computer.",
      };
  }
}
