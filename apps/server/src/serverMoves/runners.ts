import { FLEET_SERVER_MOVED_PATH, type ServerMovedNotice } from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { ServerMachineRecord } from "../db/repos/serverMachines.ts";
import { messageOf } from "../integrations/util.ts";

// Reaching the server's machines for a server move (ADR 0043): over the connection each opened, by the credential it
// connected with, whichever board is archived for the move.

const REQUEST_MS = 20_000;

/** The credential a machine connects with, from its routes; null for one that never connected by itself. */
export const deviceOfMachine = (machine: Pick<ServerMachineRecord, "routes">): string | null =>
  machine.routes.find((route) => route.kind === "socket")?.deviceId ?? null;

/** The machines on the server's list, as they are now. */
export const machinesOf = (host: BoardHost): ServerMachineRecord[] =>
  host.store.machines.all().filter((machine) => machine.replacedAt === null);

/** Whether a machine is connected now, whichever board is archived. */
export function isConnected(host: BoardHost, machine: Pick<ServerMachineRecord, "routes">): boolean {
  const deviceId = deviceOfMachine(machine);
  return deviceId !== null && host.scope(host.defaultId()).machines.connections.connected(deviceId);
}

/** A call to a machine over its connection. Throws when it isn't connected or doesn't answer in time. */
export function requestMachine(
  host: BoardHost,
  machine: Pick<ServerMachineRecord, "routes" | "name">,
  path: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_MS,
): Promise<Response> {
  const deviceId = deviceOfMachine(machine);
  if (!deviceId) return Promise.reject(new Error(`${machine.name} doesn't connect by itself, so it can't be reached`));
  return host.scope(host.defaultId()).machines.connections.request(deviceId, path, init, timeoutMs);
}

/** What became of telling one machine that the server moved. */
export interface Repointed {
  id: string;
  name: string;
  state: "moved" | "refused" | "unreached";
  why: string | null;
}

/** Tells every connected machine that the server is at `url` now. A machine that isn't connected is left as unreached. */
export async function repointMachines(
  host: BoardHost,
  url: string,
  { only }: { only?: (machine: ServerMachineRecord) => boolean } = {},
): Promise<Repointed[]> {
  const machines = machinesOf(host).filter((machine) => only?.(machine) ?? true);
  return Promise.all(
    machines.map(async (machine): Promise<Repointed> => {
      const base = { id: machine.id, name: machine.name };
      let res: Response;
      try {
        res = await requestMachine(host, machine, FLEET_SERVER_MOVED_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url } satisfies ServerMovedNotice),
        });
      } catch (error) {
        return { ...base, state: "unreached", why: messageOf(error) };
      }
      if (res.ok) return { ...base, state: "moved", why: null };
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      const why =
        res.status === 404
          ? "Its version can't follow a move: update it, then connect it again"
          : (body?.error?.message ?? `It answered ${res.status}`);
      return { ...base, state: "refused", why };
    }),
  );
}
