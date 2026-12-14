import {
  BRAND,
  FLEET_JOIN_PATH,
  JOIN_CODES_PATH,
  JoinInput,
  MACHINE_PROTOCOL_VERSION,
  type JoinCodeStatus,
  type JoinInfo,
  type JoinResult,
  type NewJoinCode,
} from "@repo/contracts";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppContext } from "../../app.ts";
import { boardLabel } from "../../boards/label.ts";
import { AppError } from "../../errors.ts";
import { clientAddressOf } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { ownerOnly } from "../publicGuard.ts";
import { handle, idParam, noContent, parseBody } from "../respond.ts";

/** A code, an id and a name, with room to spare: the one body a stranger may send. */
const MAX_JOIN_BODY_BYTES = 4 * 1024;

/**
 * Joining with a short code (docs/features/fleet.md#joining-with-a-code, ADR 0031). Making one is for whoever may manage
 * devices: the signed-in owner of a cloud server, or this computer on a board. No tool does. The swap is the one thing
 * a machine without a credential may ask, so both guards let its path through and everything it needs is checked here.
 *
 * Registered before `/api/fleet/:id`, which would take `join-codes` for a machine.
 */
export function registerFleetJoinRoutes(app: Hono, { services, config, instanceId, server }: AppContext): void {
  const { joinCodes } = services;
  if (config.role === "cortex") app.use(`${JOIN_CODES_PATH}/*`, ownerOnly);
  app.post(
    JOIN_CODES_PATH,
    handle((c) => {
      c.header("cache-control", "no-store");
      return c.json(joinCodes.create() satisfies NewJoinCode, 201);
    }),
  );
  app.get(
    `${JOIN_CODES_PATH}/:id`,
    handle((c) => c.json(joinCodes.get(idParam(c)) satisfies JoinCodeStatus)),
  );
  app.delete(
    `${JOIN_CODES_PATH}/:id`,
    handle((c) => {
      joinCodes.cancel(idParam(c));
      return noContent(c);
    }),
  );

  // Never a browser, not even one at this server's own address, which a cloud server's guard lets through.
  app.use(FLEET_JOIN_PATH, async (c, next) =>
    c.req.header("origin") === undefined ? next() : forbidden(c, "Forbidden origin"),
  );
  app.get(
    FLEET_JOIN_PATH,
    handle((c) => c.json({ id: BRAND.id, instanceId, protocolVersion: MACHINE_PROTOCOL_VERSION } satisfies JoinInfo)),
  );
  app.post(
    FLEET_JOIN_PATH,
    bodyLimit({
      maxSize: MAX_JOIN_BODY_BYTES,
      onError: (c) => c.json({ error: { code: "VALIDATION", message: "That is too large" } }, 413),
    }),
    handle(async (c) => {
      const refused = server?.readOnly() ?? null;
      if (refused) throw new AppError("CONFLICT", refused);
      const { device, token } = joinCodes.take(await parseBody(c, JoinInput), clientAddressOf(c));
      c.header("cache-control", "no-store");
      return c.json(
        {
          token,
          board: { instanceId, name: boardLabel(services.settings.get().machineName, server) },
          name: device.name,
        } satisfies JoinResult,
        201,
      );
    }),
  );
}
