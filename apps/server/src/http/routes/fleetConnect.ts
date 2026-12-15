import { BRAND, FLEET_CONNECT_PATH, MACHINE_PROTOCOL_VERSION, type FleetConnectInfo } from "@repo/contracts";
import { upgradeWebSocket } from "@hono/node-server";
import type { Hono } from "hono";
import type { WebSocket } from "ws";
import type { AppContext } from "../../app.ts";
import { boardLabel } from "../../boards/label.ts";
import { deviceOf } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { handle } from "../respond.ts";

/**
 * Where a machine connects to this board (docs/features/fleet.md#a-machine-that-connects-by-itself, ADR 0027). The guard
 * has checked the credential; only a machine's opens a connection, so that an agent's can't pose as one.
 */
export function registerFleetConnectRoute(app: Hono, { services, integrations, instanceId, server }: AppContext): void {
  app.get(
    FLEET_CONNECT_PATH,
    async (c, next) => {
      const device = deviceOf(c);
      if (device?.kind !== "runner") return forbidden(c, "Only a machine's credential connects a machine");
      // Devices are the server's, but a machine works for the board that let it join.
      if (services.devices.ofAnotherBoard(device.id)) return forbidden(c, "This machine works for another board here");
      if (server?.readOnly()) return forbidden(c, "This board is archived, so machines don't connect to it");
      return next();
    },
    // Goes on to the next handler when the request asks for no upgrade.
    upgradeWebSocket((c) => {
      const device = deviceOf(c)!;
      return { onOpen: (_event, socket) => integrations.fleet.acceptConnection(device, socket.raw as WebSocket) };
    }),
    handle((c) => {
      const { id, name } = deviceOf(c)!;
      const own = { instanceId, name: boardLabel(services.settings.get().machineName, server) };
      return c.json({
        id: BRAND.id,
        // A machine on the server's list knows it by the board it first joined (ADR 0038).
        board: server?.machines.ready() ? server.machines.identityFor(services.devices.madeFor(id), own) : own,
        protocolVersion: MACHINE_PROTOCOL_VERSION,
        device: { id, name },
      } satisfies FleetConnectInfo);
    }),
  );
}
