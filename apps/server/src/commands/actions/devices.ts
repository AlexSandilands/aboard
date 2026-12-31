import {
  BRAND,
  canJoinAt,
  runnerConnectCommand,
  type AddDeviceInput,
  type Device,
  type DeviceKind,
  type ListedDevice,
  type Passkey,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { DevicesChange } from "../../serverMoves/index.ts";
import { deviceListOf, endDevice, listedDevices } from "../../services/access/deviceList.ts";
import { UNUSED_CREDENTIAL_MS } from "../../services/access/devices.ts";
import { oneNamed } from "../named.ts";
import { ago, columns, inTime, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

// Who can use Cortex (docs/features/cortex.md#sign-in-and-devices): what is signed in, the keys and the passkeys. No
// key is ever in the record of commands (`kept`): it is given once, to the terminal that asked for it.

const KINDS: Record<DeviceKind, string> = {
  browser: "browser",
  client: "agent or app",
  connector: "assistant",
  runner: "machine",
  cli: "command line",
};

const listOf = (on: CommandOn): ListedDevice[] =>
  listedDevices({ ...deviceListOf(on.ctx), devices: on.services.devices, machines: serverOf(on).boards.machines });

// An agent reads these lists only after a yes, so until then nothing it is told says what is on them: no refusal
// (`secret`, and what only the owner is refused with before the yes) and no question (`asksPrivately`).

const deviceNamed = (on: CommandOn, named: string): ListedDevice =>
  oneNamed(listOf(on), named, {
    what: "device or key",
    many: "devices",
    list: "devices list",
    secret: on.caller.agent,
  });

/** While the server moves, its devices are the new host's to change (`ServerMoves.devicesRefusal`). */
function refuseWhileMoving(on: CommandOn, change: DevicesChange = "other"): void {
  const refused = serverOf(on).serverMoves()?.devicesRefusal(change) ?? null;
  if (refused) throw new AppError("CONFLICT", refused);
}

/** The one named, for a command that ends its credential; the other command is named for one of another kind. */
function toEnd(on: CommandOn, named: string, kinds: readonly DeviceKind[], other: string): ListedDevice {
  refuseWhileMoving(on, "revoke");
  const device = deviceNamed(on, named);
  if (!kinds.includes(device.kind)) {
    throw new AppError(
      "VALIDATION",
      on.caller.agent
        ? `This command isn't for that one: \`${other}\` ends it`
        : `${device.name} is ${aKind(device)}: \`${other}\` ends that`,
    );
  }
  return device;
}

function end(on: CommandOn, { id, name, kind }: ListedDevice): { id: string; name: string; kind: DeviceKind } {
  const server = serverOf(on);
  endDevice(
    {
      devices: on.services.devices,
      credentialRevoked: server.boards.credentialRevoked,
      revoked: () => server.serverMoves()?.revoked(),
    },
    id,
  );
  return { id, name, kind };
}

const aKind = ({ kind }: Pick<Device, "kind">): string => `${/^[aeiou]/.test(KINDS[kind]) ? "an" : "a"} ${KINDS[kind]}`;

const used = ({ lastUsedAt }: Pick<Device, "lastUsedAt">): string =>
  lastUsedAt ? `used ${ago(lastUsedAt)}` : "never used";

const about = (device: ListedDevice) => [
  { label: "Name", value: device.name },
  { label: "Kind", value: KINDS[device.kind] },
  ...(device.app ? [{ label: "Lives at", value: device.app.returnsTo }] : []),
  ...(device.machine && device.machine.name !== device.name ? [{ label: "Machine", value: device.machine.name }] : []),
  { label: "Added", value: ago(device.createdAt) },
  { label: "Last used", value: device.lastUsedAt ? ago(device.lastUsedAt) : "never" },
];

function passkeysOf(on: CommandOn): Passkey[] {
  if (on.ctx.config.signIn?.provider.kind !== "passkey") {
    throw new AppError("CONFLICT", "This Cortex doesn't sign in with passkeys, so it has none");
  }
  return on.services.passkeys.list();
}

const passkeyNamed = (on: CommandOn, named: string): Passkey =>
  oneNamed(passkeysOf(on), named, {
    what: "passkey",
    many: "passkeys",
    list: "passkeys list",
    secret: on.caller.agent,
  });

const REMINDER = "This is a list of who can use Cortex, so an agent's asks first.";

interface NewKey {
  id: string;
  name: string;
  kind: AddDeviceInput["kind"];
  /** Null once it was given: Cortex has only its hash. */
  key: string | null;
  /** The address it is for: Cortex's MCP server, or Cortex itself for a machine. */
  url: string;
  /** Nothing but Cortex's own computer reaches it there. */
  onlyHere: boolean;
  expiresAt: string | null;
}

const KEY_FOR: Record<AddDeviceInput["kind"], string> = {
  client: "an agent or an app: it uses every board, and manages nothing",
  connector: "the assistant you talk to: it uses every board, and may pass on your yes to a task",
  runner: "a machine: it runs tasks, and opens nothing else",
};

/** Refuses what would change nothing, or can't be. An agent hears it only once the yes is given, as the command runs. */
function refuseAllow(on: CommandOn, device: ListedDevice, off: boolean): void {
  on.services.devices.checkCanManage(device.id, !off);
  if (device.canManage === !off) {
    throw new AppError("CONFLICT", `${device.name} ${off ? "can't" : "can"} manage Cortex already`);
  }
}

export const deviceActions = [
  action("devices list", {
    ask: () => ({
      title: "Show what is signed in to Cortex?",
      body: REMINDER,
      facts: [],
      yes: "Show devices",
    }),
    run: (_args, on) => ({ devices: listOf(on) }),
    text: ({ devices }) =>
      devices.length === 0
        ? "Nothing is signed in."
        : columns(
            devices.map((d) => [
              d.name,
              KINDS[d.kind],
              used(d),
              [
                d.canManage && "can manage Cortex",
                d.askedAt && "asks to manage Cortex",
                d.app && `lives at ${d.app.returnsTo}`,
                d.machine && (d.machine.online ? "online" : "offline"),
                d.kind !== "browser" && d.kind !== "cli" && d.expiresAt && `ends ${inTime(d.expiresAt)} unless used`,
              ]
                .filter(Boolean)
                .join(", "),
              d.id,
            ]),
          ),
  }),

  action("devices rename", {
    prepare: ({ device: named, name }, on) => {
      refuseWhileMoving(on);
      const device = deviceNamed(on, named);
      if (device.name === name) throw new AppError("CONFLICT", `It is called ${name} already`);
      return { device: device.id, name };
    },
    asksPrivately: true,
    ask: ({ device, name }, on) => {
      const was = deviceNamed(on, device);
      return {
        title: `Rename ${was.name}?`,
        body: "Only the name in the list of devices changes. What it may do stays as it is.",
        facts: [
          { label: "Name", value: `${was.name} → ${name}` },
          { label: "Kind", value: KINDS[was.kind] },
        ],
        yes: "Rename",
      };
    },
    run: ({ device, name }, on) => {
      refuseWhileMoving(on);
      const { id, name: was } = deviceNamed(on, device);
      return { id, was, name: on.services.devices.rename(id, name).name };
    },
    text: ({ was, name }) => `${was} is called ${name} now.`,
  }),

  action("devices allow", {
    prepare: ({ device: named, off = false }, on) => {
      refuseWhileMoving(on);
      const device = deviceNamed(on, named);
      if (!on.caller.agent) refuseAllow(on, device, off);
      return { device: device.id, off };
    },
    asksPrivately: true,
    ask: ({ device: id, off }, on) => {
      const device = deviceNamed(on, id);
      return {
        title: off ? `Stop ${device.name} from managing Cortex?` : `Let ${device.name} manage Cortex?`,
        body: off
          ? "It still uses every board, and no longer changes machines, devices, boards, backups or Sail."
          : "It can change machines, devices, boards, backups and Sail, and give the yes that commands wait for. Only allow a device that is yours.",
        facts: about(device),
        yes: off ? "Stop it" : "Let it manage Cortex",
      };
    },
    run: ({ device, off }, on) => {
      refuseWhileMoving(on);
      const found = deviceNamed(on, device);
      refuseAllow(on, found, off);
      return on.services.devices.setCanManage(found.id, !off);
    },
    text: ({ name, canManage }) => `${name} ${canManage ? "can manage Cortex now" : "can't manage Cortex any more"}.`,
  }),

  action("devices sign-out", {
    prepare: ({ device }, on) => ({
      device: toEnd(on, device, ["browser", "connector", "cli"], "keys revoke").id,
    }),
    asksPrivately: true,
    ask: ({ device: id }, on) => {
      const device = deviceNamed(on, id);
      const last = device.canManage && !on.services.devices.managed(id);
      return {
        title: `Sign ${device.name} out?`,
        body: last
          ? "It is the last device that can manage Cortex: the next browser you sign in with can then."
          : "It has to sign in again before it can use Cortex.",
        facts: about(device),
        yes: "Sign out",
      };
    },
    run: ({ device }, on) => end(on, toEnd(on, device, ["browser", "connector", "cli"], "keys revoke")),
    text: ({ name }) => `Signed ${name} out.`,
  }),

  action("keys create", {
    prepare: ({ name, kind = "client" }, on) => {
      refuseWhileMoving(on);
      return { name, kind };
    },
    ask: ({ name, kind }, on) => ({
      title: `Make a key called ${name}?`,
      body: `Whoever has the key can use Cortex with it. It is shown once, to ${on.caller.name}, and ends by itself when nobody uses it within ${plural(UNUSED_CREDENTIAL_MS / 60_000, "minute")}.`,
      facts: [{ label: "It is for", value: KEY_FOR[kind] }],
      yes: "Make key",
    }),
    run: ({ name, kind }, on): NewKey => {
      refuseWhileMoving(on);
      const { device, token } = on.services.devices.add({ kind, name });
      const { joinAddress } = on.ctx.integrations.fleet.list();
      const known = canJoinAt(joinAddress.url, joinAddress) ? joinAddress.url : null;
      const origin = known ?? `http://127.0.0.1:${on.ctx.config.port}`;
      return {
        id: device.id,
        name,
        kind,
        key: token,
        url: kind === "runner" ? origin : `${origin}/mcp`,
        onlyHere: known === null,
        expiresAt: device.expiresAt,
      };
    },
    kept: (made) => ({ ...made, key: null }),
    text: ({ name, kind, key, url, onlyHere, expiresAt }) =>
      key === null
        ? `Made the key ${name}, and showed it to whoever asked. It isn't kept. If it is lost, end it with \`keys revoke\` and make another.`
        : lines(
            `The key ${name}. It isn't shown again:`,
            `\n  ${key}\n`,
            kind === "runner"
              ? `On the machine, where ${BRAND.name}'s runner is installed: ${runnerConnectCommand({ url, code: key })}`
              : `Send it to ${url} as \`Authorization: Bearer <key>\`.`,
            onlyHere &&
              "Cortex knows no address that other computers reach it at: this one is for its own computer only.",
            expiresAt && `It ends ${inTime(expiresAt)} unless it is used.`,
          ),
  }),

  action("keys revoke", {
    prepare: ({ key }, on) => ({ key: toEnd(on, key, ["client", "connector", "runner"], "devices sign-out").id }),
    asksPrivately: true,
    ask: ({ key }, on) => {
      const device = deviceNamed(on, key);
      return {
        title: `End the key of ${device.name}?`,
        body:
          device.kind === "runner"
            ? "The machine is cut off at once, and has to join again. Approvals its trust gave are taken back."
            : "It stops working at once, and can't be brought back.",
        facts: about(device),
        yes: "End key",
      };
    },
    run: ({ key }, on) => end(on, toEnd(on, key, ["client", "connector", "runner"], "devices sign-out")),
    text: ({ name }) => `Ended the key of ${name}.`,
  }),

  action("passkeys list", {
    prepare: (args, on) => (passkeysOf(on), args),
    ask: () => ({ title: "Show your passkeys?", body: REMINDER, facts: [], yes: "Show passkeys" }),
    run: (_args, on) => ({ passkeys: passkeysOf(on) }),
    text: ({ passkeys }) =>
      passkeys.length === 0
        ? "There are no passkeys."
        : columns(passkeys.map((p) => [p.name, `added ${ago(p.createdAt)}`, used(p), p.id])),
  }),

  action("passkeys rename", {
    prepare: ({ passkey: named, name }, on) => {
      refuseWhileMoving(on);
      const passkey = passkeyNamed(on, named);
      if (passkey.name === name) throw new AppError("CONFLICT", `It is called ${name} already`);
      return { passkey: passkey.id, name };
    },
    asksPrivately: true,
    ask: ({ passkey, name }, on) => {
      const { name: was } = passkeyNamed(on, passkey);
      return {
        title: `Rename the passkey ${was}?`,
        body: "Only its name in the list changes.",
        facts: [{ label: "Name", value: `${was} → ${name}` }],
        yes: "Rename",
      };
    },
    run: ({ passkey, name }, on) => {
      refuseWhileMoving(on);
      const { id, name: was } = passkeyNamed(on, passkey);
      return { id, was, name: on.services.passkeys.rename(id, name).name };
    },
    text: ({ was, name }) => `${was} is called ${name} now.`,
  }),

  action("passkeys remove", {
    prepare: ({ passkey: named }, on) => {
      refuseWhileMoving(on, "revoke");
      const { id } = passkeyNamed(on, named);
      // An agent hears that it is the last one only once the yes is given.
      const refused = on.caller.agent ? null : on.services.passkeys.revokeRefusal();
      if (refused) throw new AppError("CONFLICT", refused);
      return { passkey: id };
    },
    asksPrivately: true,
    ask: ({ passkey: id }, on) => {
      const passkey = passkeyNamed(on, id);
      return {
        title: `Remove the passkey ${passkey.name}?`,
        body: "Nobody can sign in with it any more. Browsers that signed in with it stay signed in.",
        facts: [
          { label: "Added", value: ago(passkey.createdAt) },
          { label: "Last used", value: passkey.lastUsedAt ? ago(passkey.lastUsedAt) : "never" },
        ],
        yes: "Remove passkey",
      };
    },
    run: ({ passkey }, on) => {
      refuseWhileMoving(on, "revoke");
      const { id, name } = passkeyNamed(on, passkey);
      on.services.passkeys.revoke(id);
      serverOf(on).serverMoves()?.revoked();
      return { id, name };
    },
    text: ({ name }) => `Removed the passkey ${name}.`,
  }),
];
