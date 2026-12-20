import { chmodSync, mkdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import type { Context } from "hono";
import type { WebSocketServer } from "ws";

// With Tailscale sign-in, `tailscale serve` reaches Cortex on a Unix socket of its own
// (docs/features/cortex.md#tailscale). serve sets `Tailscale-User-Login` and removes any copy the client sent, but over
// loopback any program on the computer can send that header too (M2). The socket is in a folder only the server's user
// opens, and tailscaled runs as root, so a request on it came through serve, and its login header is serve's.

/** Where `tailscale serve` reaches the server: `tailscale serve --bg unix:<this>`. */
export const serveSocketPath = (homeDir: string): string => join(homeDir, "serve", "tailscale.sock");

const throughServe = new WeakSet<object>();

/** Marks a request's connection as one that came in on serve's socket. Tests mark theirs too. */
export const markThroughServe = (incoming: object): void => void throughServe.add(incoming);

/** Whether this request came in on serve's socket, so `tailscale serve` set its identity headers. */
export function cameThroughServe(c: Context): boolean {
  const incoming = (c.env as { incoming?: object } | undefined)?.incoming;
  return incoming !== undefined && throughServe.has(incoming);
}

type Fetch = (request: Request, env: { incoming: object }) => Response | Promise<Response>;

/**
 * Listens on serve's socket, readable and writable by the server's user alone, until the server closes. `websocket`
 * is as the server's port has it: a machine's connection comes through serve too.
 */
export async function listenForServe(
  homeDir: string,
  fetch: Fetch,
  websocket: { server: WebSocketServer },
): Promise<Server> {
  const path = serveSocketPath(homeDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // An existing folder keeps its mode; this one is ours to restrict.
  chmodSync(dirname(path), 0o700);
  // A socket left by a server that stopped without closing it.
  rmSync(path, { force: true });
  const server = createAdaptorServer({
    websocket,
    fetch: (request, env) => {
      markThroughServe(env.incoming);
      return fetch(request, env);
    },
  }) as Server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return server;
}
