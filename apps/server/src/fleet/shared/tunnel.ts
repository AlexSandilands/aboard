import type { MachineRoute } from "@repo/contracts";
import type { MachineConnections } from "../cortex/connections.ts";

// Opening one route to a machine (docs/features/fleet.md#routes): the connection it opened to this board. When to try it
// again is link.ts.

/** An open route: the URL the runner answers at through it. */
export interface RouteHandle {
  url: string;
  close(): void;
  /** Resolves when the route ended by itself (the connection closed), with why, in a sentence. */
  ended: Promise<string>;
}

export type OpenRoute = (route: MachineRoute) => Promise<RouteHandle>;

export function createRouteOpener(connections: Pick<MachineConnections, "open">): OpenRoute {
  // Async, so that a connection that isn't there rejects like any other route that can't be opened.
  return async (route) => connections.open(route.deviceId);
}
