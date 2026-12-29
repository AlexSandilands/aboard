import { rmSync } from "node:fs";
import { SESSION_PATH, type SessionInfo } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createDevicesService } from "../services/access/devices.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { createClosedApp, createFront } from "./front.ts";
import type { BoardHost } from "./host.ts";
import { openServerStore } from "./store.ts";

// The addresses of boards that can't be read: a deleted one, and one that couldn't be opened (m44).

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function server() {
  const store = openServerStore(":memory:");
  const config = serverConfig({ port: 4317 });
  cleanups.push(() => {
    store.close();
    rmSync(config.homeDir, { recursive: true, force: true });
  });
  // The front needs no more of a host than this for an address with the id of a board that is gone.
  const host = { store, config, fetchOf: () => null, isId: () => true } as unknown as BoardHost;
  const devices = createDevicesService({ server: store, now: () => new Date() });
  return { host, devices };
}

const ask = (fetch: (request: Request) => Response | Promise<Response>, path: string, token: string) =>
  fetch(
    new Request(`http://127.0.0.1:4317${path}`, {
      headers: { host: "127.0.0.1:4317", authorization: `Bearer ${token}` },
    }),
  );

describe("the session of an agent at a board that can't be read", () => {
  it.each(["deleted", "closed"] as const)(
    "at a %s board says its credential has no limit left, as the server has it",
    async (which) => {
      const { host, devices } = server();
      const { device, token } = devices.add({ kind: "client", name: "agent" });
      expect(device.expiresAt).not.toBeNull();
      const fetch =
        which === "deleted"
          ? (request: Request) => createFront(host, (app) => (r) => app.fetch(r))(request, undefined)
          : (request: Request) => createClosedApp(host, { id: "closed", why: "unreadable" }).fetch(request);
      const path = which === "deleted" ? `/b/deleted1${SESSION_PATH}` : SESSION_PATH;
      for (let i = 0; i < 2; i++) {
        const res = await ask(fetch, path, token);
        expect(res.status).toBe(200);
        const body = (await res.json()) as SessionInfo;
        expect(body.device.expiresAt).toBe(devices.verify(token)!.expiresAt);
        expect(body.device.expiresAt).toBeNull();
      }
    },
  );
});
