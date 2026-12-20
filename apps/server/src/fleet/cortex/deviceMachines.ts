import type { DeviceMachine } from "@repo/contracts";
import type { Integrations } from "../../integrations/types.ts";

// The machines Devices lists, by the credential each connects with (docs/features/cortex.md#the-devices-page).

/** One board's machines that joined, by the credential each connects with. */
export const machinesByDevice = (integrations: Pick<Integrations, "fleet">): Map<string, DeviceMachine> =>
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
