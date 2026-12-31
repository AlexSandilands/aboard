import type { CallerTrust, DeviceMachine, ListedDevice } from "@repo/contracts";
import type { AppContext } from "../../app.ts";
import { deviceOfMachine } from "../machines/machineTrust.ts";
import type { DevicesService } from "./devices.ts";

// Everything that is signed in, for the devices page and `devices list` (docs/features/cortex.md#sign-in-and-devices).

export interface DeviceListDeps {
  devices: Pick<DevicesService, "list" | "asks" | "appsOf">;
  /** The machines that joined, by the credential each connects with. */
  machines: () => Map<string, DeviceMachine>;
  /** A machine's credential's trust (ADR 0046), `self` for this computer's runner; null for the other kinds. */
  trustOf: (deviceId: string) => CallerTrust | null;
  /** Where an app that connected by signing in sends the owner back to; null for any other device. */
  redirectOf: (deviceId: string) => string | null;
}

/** The host of an app's callback, or its scheme for one of an app's own. */
const returnHost = (redirectUri: string): string => {
  const url = new URL(redirectUri);
  return url.host || url.protocol;
};

export function listedDevices({ devices, machines, trustOf, redirectOf }: DeviceListDeps): ListedDevice[] {
  const joined = machines();
  const asks = new Map(devices.asks().map((ask) => [ask.id, ask.askedAt]));
  const apps = devices.appsOf();
  return devices.list().map((device) => {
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
}

/** How a board knows its devices' trust and apps, by its own Fleet. */
export const deviceListOf = ({
  services,
}: Pick<AppContext, "services">): Pick<DeviceListDeps, "trustOf" | "redirectOf"> => ({
  trustOf: (id) => {
    const machine = services.fleet.list().find((m) => deviceOfMachine(m) === id);
    return machine ? services.machineTrust.of(machine).level : services.devices.trustOf(id);
  },
  redirectOf: (id) => services.connectorAccess.redirectOf(id),
});

export interface Revoking {
  devices: Pick<DevicesService, "revoke">;
  /** What is connected with it is cut off, on every board. */
  credentialRevoked: (deviceId: string) => void;
  /** A move of the server keeps what was revoked while it rolls back (`ServerMoves.revoked`). */
  revoked: () => void;
}

/** Ends a device's credential, and whatever goes on with it. */
export function endDevice({ devices, credentialRevoked, revoked }: Revoking, id: string): void {
  devices.revoke(id);
  credentialRevoked(id);
  revoked();
}
