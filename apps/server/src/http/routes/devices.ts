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
import { deviceOf, ownerOnly } from "../publicGuard.ts";
import { handle, idParam, noContent, parseBody } from "../respond.ts";

/** A cloud server's devices. REST only: no tool or agent may add, rename or revoke one. */
export function registerDeviceRoutes(app: Hono, { services }: AppContext): void {
  const { devices } = services;

  app.get(
    SESSION_PATH,
    handle((c) => {
      const device = deviceOf(c)!;
      return c.json({ device, owner: device.kind === "browser" } satisfies SessionInfo);
    }),
  );

  // Covers the path itself too, and whatever is added under it.
  app.use(`${DEVICES_PATH}/*`, ownerOnly);
  app.get(
    DEVICES_PATH,
    handle((c) => c.json({ devices: devices.list(), current: deviceOf(c)!.id } satisfies DeviceList)),
  );
  app.post(
    DEVICES_PATH,
    handle(async (c) => {
      const added = devices.add(await parseBody(c, AddDeviceInput));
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
      devices.revoke(idParam(c));
      return noContent(c);
    }),
  );
}
