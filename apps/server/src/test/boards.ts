import { rmSync } from "node:fs";
import { BOARDS_PATH, type BoardList, type ListedBoard } from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import type { Config } from "../config.ts";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import { startServer, type RunningServer } from "../server.ts";
import { withoutProcesses } from "./harness.ts";
import { serverConfig } from "./serverConfig.ts";

type Init = RequestInit & { json?: unknown };

export interface BoardsServer {
  server: RunningServer;
  config: Config;
  host: BoardHost;
  /** A request as a page of this server sends it. */
  request(path: string, init?: Init): Promise<Response>;
  json<T>(path: string, init?: Init): Promise<T>;
  list(): Promise<ListedBoard[]>;
  add(name: string, from?: string): Promise<ListedBoard>;
  /** Stops it and starts another on the same data dir. */
  restart(overrides?: IntegrationOverrides): Promise<BoardsServer>;
  stop(): Promise<void>;
}

/** A whole server on a temp data dir, for tests of more than one board. `stopServers` ends those a test left running. */
export async function boardsServer(
  given: Partial<Config> = {},
  overrides: IntegrationOverrides = {},
): Promise<BoardsServer> {
  const config = serverConfig(given);
  const server = await startServer(config, withoutProcesses(overrides));
  const request = (path: string, { json, ...init }: Init = {}) =>
    fetch(`${server.url}${path}`, {
      redirect: "manual",
      ...init,
      headers: {
        origin: server.url,
        ...(json === undefined ? {} : { "content-type": "application/json" }),
        ...(init.headers as Record<string, string> | undefined),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
  const json = async <T>(path: string, init?: Init): Promise<T> => {
    const res = await request(path, init);
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  const self: BoardsServer = {
    server,
    config,
    host: server.boards as BoardHost,
    request,
    json,
    list: async () => (await json<BoardList>(BOARDS_PATH)).boards,
    add: (name, from = "") =>
      json<ListedBoard>(`${from}${BOARDS_PATH}`, { method: "POST", json: { name, color: 200 } }),
    async restart(next = overrides) {
      await self.stop();
      return boardsServer(config, next);
    },
    async stop() {
      running.delete(self);
      await server.close();
    },
  };
  running.add(self);
  homes.add(config.homeDir);
  return self;
}

const running = new Set<BoardsServer>();
const homes = new Set<string>();

export async function stopServers(): Promise<void> {
  await Promise.all([...running].map((s) => s.stop()));
  const ended = [...homes];
  // First, so a folder that can't be removed fails the test that left it and none after it.
  homes.clear();
  // Retried, as on Windows a git process of the server's can hold a folder a moment longer (EPERM).
  for (const home of ended) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
