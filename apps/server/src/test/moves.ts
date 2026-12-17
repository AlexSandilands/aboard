import { createServer } from "node:net";
import { SIGN_IN_PATH } from "@repo/contracts";
import { expect } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import type { IntegrationOverrides } from "../integrations/index.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";

// Real Cortex servers on free ports, and the owner's browser on one: for tests of bringing the old board server's boards
// into Cortex and of board files (#399, #410).

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** A server on a free port: another test running beside this one may take the port first, and then it tries another. */
async function onFreePort(start: (port: number) => Promise<BoardsServer>): Promise<BoardsServer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await start(await freePort());
    } catch (error) {
      if (attempt >= 5 || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
}

/** A Cortex on a free port, as `boardsServer` starts one. */
export async function computer(overrides: IntegrationOverrides = {}): Promise<BoardsServer> {
  return onFreePort((port) => boardsServer({ port }, overrides));
}

/** The owner's browser on Cortex: it keeps its cookie and follows nothing by itself. */
export async function ownerBrowser(server: BoardsServer) {
  const cookies = new Map<string, string>();
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.size > 0) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
    if (init.method && init.method !== "GET") headers.set("origin", server.server.url);
    headers.set("accept", "text/html");
    const res = await fetch(new URL(path, server.server.url), { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      cookies.set(name!, value!);
    }
    return res;
  };
  const started = await request(SIGN_IN_PATH);
  const standIn = new URL(started.headers.get("location")!, server.server.url);
  expect(standIn.pathname).toBe(STAND_IN_PATH);
  const code = `owner.${standIn.searchParams.get("code_challenge")}`;
  const signedIn = await request(
    `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
  );
  expect(signedIn.status).toBe(302);
  return { request };
}

export type MovingContext = NonNullable<ReturnType<BoardsServer["host"]["moving"]["contextOf"]>>;
