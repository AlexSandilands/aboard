import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import { SIGN_IN_PATH } from "@repo/contracts";
import { expect } from "vitest";
import { STAND_IN_PATH } from "../integrations/signIn/standIn.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { boardsServer, type BoardsServer } from "./boards.ts";
import { ownFetch } from "./ownFetch.ts";

// Real Cortex servers on free ports, and the owner's browser on one: for tests of bringing the old board server's boards
// into Cortex and of board files.

export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const listens = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

/** The ports given in this process, over all its test files. */
const givenPorts = new Set<number>();

/**
 * A port nothing listens on, for a server that needs to know its port before it starts or to start again on it. Not one
 * the system picks (`listen(0)`): it gives those to outgoing connections too (from 32768 on Linux, 49152 on Windows and
 * macOS), so one made by a test running beside this could take the port before the server binds it, or while it restarts.
 * Never one given before: `fetch` keeps connections by address, and may use one to a server an earlier test stopped for
 * the next server on its port, which fails with a reset (#349).
 */
export async function freePort(): Promise<number> {
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const port = randomInt(20_000, 32_000);
    if (givenPorts.has(port)) continue;
    if (await listens(port)) {
      givenPorts.add(port);
      return port;
    }
  }
  throw new Error("Found no free port between 20000 and 32000");
}

/** A server on a free port: another test running beside this one may take the port first, and then it tries another. */
export async function onFreePort(start: (port: number) => Promise<BoardsServer>): Promise<BoardsServer> {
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

/** The cookies of the owner's browser on each Cortex, by its data folder: a restart takes another port. */
const cookiesOn = new Map<string, Map<string, string>>();

/**
 * The owner's browser on Cortex: it keeps its cookies and follows nothing by itself. Asked for again, it is the same
 * browser signing in again, so it can manage Cortex as it could before (ADR 0051).
 */
export function ownerBrowser(server: BoardsServer) {
  const { homeDir } = server.config;
  const cookies = cookiesOn.get(homeDir) ?? new Map<string, string>();
  cookiesOn.set(homeDir, cookies);
  return ownerBrowserAt(server.server.url, cookies);
}

/** The owner's browser on the Cortex at `url`, signed in with the stand-in. `json` sends a body and reads the answer. */
export async function ownerBrowserAt(url: string, cookies = new Map<string, string>()) {
  const request = async (path: string, init: RequestInit & { json?: unknown } = {}) => {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (cookies.size > 0) headers.set("cookie", [...cookies].map(([n, v]) => `${n}=${v}`).join("; "));
    if (rest.method && rest.method !== "GET") headers.set("origin", url);
    headers.set("accept", json === undefined ? "text/html" : "application/json");
    if (json !== undefined) headers.set("content-type", "application/json");
    const res = await ownFetch(new URL(path, url), {
      ...rest,
      headers,
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      cookies.set(name!, value!);
    }
    return res;
  };
  const started = await request(SIGN_IN_PATH);
  const standIn = new URL(started.headers.get("location")!, url);
  expect(standIn.pathname).toBe(STAND_IN_PATH);
  const code = `owner.${standIn.searchParams.get("code_challenge")}`;
  const signedIn = await request(
    `/auth/callback?${new URLSearchParams({ state: standIn.searchParams.get("state")!, code }).toString()}`,
  );
  expect(signedIn.status).toBe(302);
  const json = async <T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> => {
    const res = await request(path, init);
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  return { request, json };
}

export type MovingContext = NonNullable<ReturnType<BoardsServer["host"]["moving"]["contextOf"]>>;
