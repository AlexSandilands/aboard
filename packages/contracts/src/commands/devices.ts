import { AddDeviceInput, DeviceName } from "../access/devices.ts";
import { command } from "./define.ts";
import { z } from "zod";

// Who can use Cortex (docs/features/cortex.md#sign-in-and-devices): the browsers that are signed in, the keys of agents
// and machines, and the owner's passkeys.

const device = z.string().trim().min(1).max(200).describe("The device or key, by name or id. `devices list` has them.");
const passkey = z.string().trim().min(1).max(200).describe("The passkey, by name or id. `passkeys list` has them.");
const newName = DeviceName.describe("Its new name.");

export const DEVICE_COMMANDS = [
  command({
    name: "devices list",
    group: "devices",
    summary: "List what is signed in to Cortex: browsers, apps, agents' keys, machines and terminals",
    keywords: ["keys", "sessions", "browsers", "tokens", "credentials", "access"],
    right: "agentAsks",
  }),
  command({
    name: "devices rename",
    group: "devices",
    summary: "Give a signed-in browser or a key another name",
    input: { device, name: newName },
    positionals: ["device", "name"],
    flags: { device: { value: "device" } },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "devices allow",
    group: "devices",
    summary: "Let a browser or the desktop app manage Cortex, or stop it",
    details:
      "One that can manage Cortex changes its machines, devices, boards, backups and Sail, and gives the yes that commands wait for.",
    keywords: ["manage", "permission", "admin"],
    examples: [
      { run: "devices allow phone", does: "Let it manage Cortex" },
      { run: "devices allow phone --off", does: "It uses the boards only" },
    ],
    input: { device, off: z.boolean().optional().describe("Take it away.") },
    positionals: ["device"],
    flags: { device: { value: "device" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "devices sign-out",
    group: "devices",
    summary: "Sign a browser, an app or a terminal out",
    details: "It has to sign in again. To end the key of an agent or a machine, use `keys revoke`.",
    keywords: ["logout", "remove", "lost", "end"],
    input: { device },
    positionals: ["device"],
    flags: { device: { value: "device" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "keys create",
    group: "devices",
    summary: "Make a key for an agent, an app or a machine",
    details:
      "The key is shown once, in this terminal, after the yes on the board. It ends by itself when nobody uses it within 10 minutes. A computer that runs tasks is easier to join with `machines add`.",
    keywords: ["token", "credential", "add", "new", "mcp"],
    examples: [{ run: "keys create laptop-codex", does: "A key for an agent that calls Cortex itself" }],
    input: {
      name: DeviceName.describe("What to call it, so that you know it in the list."),
      kind: AddDeviceInput.shape.kind
        .optional()
        .describe(
          "`client`: an agent or an app. `connector`: the assistant you talk to, which may pass on your yes to a task. `runner`: a machine. A client unless set.",
        ),
    },
    positionals: ["name"],
    flags: { name: { value: "name" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "keys revoke",
    group: "devices",
    summary: "End the key of an agent, an app or a machine",
    details: "It stops working at once. A machine whose key is ended has to join again.",
    keywords: ["delete", "remove", "end", "token"],
    input: { key: device },
    positionals: ["key"],
    flags: { key: { value: "key" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "passkeys list",
    group: "devices",
    summary: "List your passkeys, on a Cortex that signs in with them",
    keywords: ["sign-in", "webauthn"],
    right: "agentAsks",
  }),
  command({
    name: "passkeys rename",
    group: "devices",
    summary: "Give a passkey another name",
    input: { passkey, name: newName },
    positionals: ["passkey", "name"],
    flags: { passkey: { value: "passkey" } },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "passkeys remove",
    group: "devices",
    summary: "Remove a passkey, so that nobody signs in with it any more",
    details: "Browsers that signed in with it stay signed in. The last passkey can't be removed.",
    keywords: ["delete", "revoke"],
    input: { passkey },
    positionals: ["passkey"],
    flags: { passkey: { value: "passkey" } },
    right: "alwaysAsks",
    changes: true,
  }),
] as const;
