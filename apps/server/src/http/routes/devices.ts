import {
  AddDeviceInput,
  DEVICES_PATH,
  RenameDeviceInput,
  SESSION_PATH,
  type AddDeviceResult,
  type DeviceList,
  type SessionInfo,
} from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { deviceOf } from "../caller.ts";
import { ownerOnly } from "../publicGuard.ts";
import { handle, idParam, noContent, parseBody } from "../respond.ts";

/**
 * The credentials this server has handed out. No tool gives one. On a cloud server only its signed-in owner manages
 * them; on a board, whoever is at this computer does, and there they are only for machines that connect to it
 * (docs/features/fleet.md#a-machine-that-connects-by-itself): nothing else about a board is open to another computer.
 */
export function registerDeviceRoutes(app: Hono, { services, integrations, config }: AppContext): void {
  const { devices } = services;
  const cloud = config.role === "cortex";

  if (cloud) {
    app.get(
      SESSION_PATH,
      handle((c) => {
        const device = deviceOf(c)!;
        return c.json({ device, owner: device.kind === "browser" } satisfies SessionInfo);
      }),
    );
    // Covers the path itself too, and whatever is added under it.
    app.use(`${DEVICES_PATH}/*`, ownerOnly);
  }
  app.get(
    DEVICES_PATH,
    handle((c) => c.json({ devices: devices.list(), current: deviceOf(c)?.id ?? null } satisfies DeviceList)),
  );
  app.post(
    DEVICES_PATH,
    handle(async (c) => {
      const input = await parseBody(c, AddDeviceInput);
      if (!cloud && input.kind !== "runner") {
        throw new AppError("VALIDATION", "A board on your own computer hands out credentials to machines only.");
      }
      const added = devices.add(input);
      // The one response that carries the token; nothing may keep it.
      c.header("cache-control", "no-store");
      return c.json(added satisfies AddDeviceResult, 201);
    }),
  );
  app.patch(
    `${DEVICES_PATH}/:id`,
    handle(async (c) => c.json(devices.rename(idParam(c), (await parseBody(c, RenameDeviceInput)).name))),
  );
  app.delete(
    `${DEVICES_PATH}/:id`,
    handle((c) => {
      const id = idParam(c);
      devices.revoke(id);
      integrations.fleet.credentialRevoked(id);
      return noContent(c);
    }),
  );
}
