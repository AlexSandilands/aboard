import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { MACHINE_PROTOCOL_VERSION, MachineFrame, type BoardFrame } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { ConnectionFile, StoredConnection } from "./connectionFile.ts";
import { CortexUnreachableError } from "./cortexLink.ts";
import { createOutward, type Outward } from "./outward.ts";
import { bytesOf, decodeFrame, encodeFrame } from "../shared/socket.ts";

// The machine's asks over the connection it opened to a Cortex (ADR 0042), against a server's end that the test plays.

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const quiet = { warn: () => {}, info: () => {} };
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 10 });

type Ask = Extract<MachineFrame, { type: "ask" }> & { params: unknown };

/** A server's end: lets every machine in, says whether it takes asks, and hands the test what it is asked. */
async function fakeServer(asks: boolean, protocolVersion = MACHINE_PROTOCOL_VERSION) {
  const sockets = new WebSocketServer({ noServer: true });
  const http = createServer();
  http.on("upgrade", (request, socket, head) =>
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit("connection", ws, request)),
  );
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        sockets.clients.forEach((ws) => ws.terminate());
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  );
  const address = http.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const board = { instanceId: randomUUID(), name: "Cortex" };
  const asked: Ask[] = [];
  let socket: WebSocket | null = null;
  sockets.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (data) => {
      const frame = decodeFrame(MachineFrame, bytesOf(data));
      if (frame?.head.type !== "ask") return;
      asked.push({ ...frame.head, params: JSON.parse(new TextDecoder().decode(frame.body)) as unknown });
    });
    ws.send(encodeFrame({ type: "welcome", board, protocolVersion, ...(asks ? { asks: true } : {}) }));
  });
  const answer = (id: number, result: unknown) =>
    socket!.send(
      encodeFrame(
        { type: "answer", id, ok: true } satisfies BoardFrame,
        new TextEncoder().encode(JSON.stringify(result)),
      ),
    );
  const refuse = (id: number, error: string) =>
    socket!.send(encodeFrame({ type: "answer", id, ok: false, error } satisfies BoardFrame));
  return { url, board, asked, answer, refuse, drop: () => socket?.terminate() };
}

function memoryFile(initial: StoredConnection): ConnectionFile & { stored: () => StoredConnection | null } {
  let stored: StoredConnection | null = initial;
  return {
    read: () => stored,
    write: (connection) => (stored = connection),
    remove: () => (stored = null),
    stored: () => stored,
  };
}

async function connectedTo(server: Awaited<ReturnType<typeof fakeServer>>, known: { cortex?: boolean } = {}) {
  const file = memoryFile({ url: server.url, token: "id.secret", board: server.board, ...known });
  const outward: Outward = createOutward({
    file,
    serve: () => Promise.resolve(new Response(null, { status: 404 })),
    fileCheckMs: 50,
    retryDelay: () => 60_000,
    log: quiet,
  });
  outward.start();
  cleanups.push(() => outward.close());
  await until(() => expect(outward.status().state).toBe("connected"));
  return { outward, file };
}

describe("a machine's asks over its connection to a Cortex", () => {
  it("are answered by their id, in whatever order the answers come", async () => {
    const server = await fakeServer(true);
    const { outward, file } = await connectedTo(server);
    // The welcome said it is a Cortex: the machine remembers it, so it keeps no copies even while Cortex is away.
    expect(file.stored()?.cortex).toBe(true);
    expect(outward.cortex()).toMatchObject({ url: server.url, board: server.board, downSince: null });

    const first = outward.ask(null, "callTool", { name: "get_task", arguments: { task: "#1" } }, 5_000);
    const second = outward.ask("b2", "callTool", { name: "list_projects", arguments: {} }, 5_000);
    await until(() => expect(server.asked).toHaveLength(2));
    expect(server.asked[0]).toMatchObject({
      board: null,
      method: "callTool",
      params: { name: "get_task", arguments: { task: "#1" } },
    });
    expect(server.asked[1]).toMatchObject({ board: "b2", method: "callTool" });
    server.answer(server.asked[1]!.id, { text: "projects", isError: false });
    server.answer(server.asked[0]!.id, { text: "task", isError: false });
    await expect(first).resolves.toEqual({ text: "task", isError: false });
    await expect(second).resolves.toEqual({ text: "projects", isError: false });
  });

  it("wait as long as the ask may take, and give up after that", async () => {
    const server = await fakeServer(true);
    const { outward } = await connectedTo(server);
    const slow = outward.ask(null, "callTool", { name: "merge_task_pr", arguments: {} }, 2_000);
    const hasty = outward.ask(null, "callTool", { name: "get_task", arguments: {} }, 100);
    await expect(hasty).rejects.toThrow(CortexUnreachableError);
    await expect(hasty).rejects.toThrow("didn't answer within");
    // Sent, so the server may have done it: the agent is told to look before it repeats it.
    await expect(hasty).rejects.toMatchObject({ sent: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    server.answer(server.asked[0]!.id, { text: "merged", isError: false });
    await expect(slow).resolves.toEqual({ text: "merged", isError: false });
    // An answer to an ask given up on is dropped, and breaks nothing.
    server.answer(server.asked[1]!.id, { text: "late", isError: false });
    const next = outward.ask(null, "findTask", { ref: "#1" }, 2_000);
    await until(() => expect(server.asked).toHaveLength(3));
    server.answer(server.asked[2]!.id, { id: "t", title: "One" });
    await expect(next).resolves.toEqual({ id: "t", title: "One" });
  });

  it("fail at once when the connection drops, and say since when it is down", async () => {
    const server = await fakeServer(true);
    const { outward } = await connectedTo(server);
    const waiting = outward.ask(null, "callTool", { name: "get_task", arguments: {} }, 30_000);
    await until(() => expect(server.asked).toHaveLength(1));
    const before = Date.now();
    server.drop();
    await expect(waiting).rejects.toThrow(CortexUnreachableError);
    await expect(waiting).rejects.toMatchObject({ sent: true });
    await until(() => expect(outward.cortex()?.downSince).not.toBeNull());
    expect(outward.cortex()!.downSince!.getTime()).toBeGreaterThanOrEqual(before - 5);
    // Nothing is queued while it is down.
    await expect(outward.ask(null, "callTool", { name: "get_task", arguments: {} }, 1_000)).rejects.toThrow(
      "can't be reached right now",
    );
  });

  it("carry the server's refusal as it said it", async () => {
    const server = await fakeServer(true);
    const { outward } = await connectedTo(server);
    const asked = outward.ask("someone-elses", "callTool", { name: "get_task", arguments: {} }, 5_000);
    await until(() => expect(server.asked).toHaveLength(1));
    server.refuse(server.asked[0]!.id, "There is no board someone-elses on this server that runs now");
    await expect(asked).rejects.toThrow("There is no board someone-elses");
    await expect(asked).rejects.not.toThrow(CortexUnreachableError);
  });

  it("aren't made to a board on a computer, whose tasks the machine still holds copies of", async () => {
    const server = await fakeServer(false);
    const { outward, file } = await connectedTo(server);
    expect(file.stored()?.cortex).not.toBe(true);
    expect(outward.cortex()).toBeNull();
    await expect(outward.ask(null, "callTool", {}, 1_000)).rejects.toMatchObject({
      name: "CortexUnreachableError",
      sent: false,
    });
    expect(server.asked).toHaveLength(0);
  });

  it.each([
    // Cortex's welcome to a machine of another protocol says it is Cortex, as it always has, and takes no asks from it.
    { welcome: "says it is Cortex, as Cortex's does", asks: true, known: {} },
    { welcome: "says it is Cortex, to a machine that knew", asks: true, known: { cortex: true } },
    // One that says nothing of it (a later protocol's, say) doesn't make the machine forget what it knew.
    { welcome: "says nothing of it", asks: false, known: { cortex: true } },
  ])(
    "aren't made to a Cortex of another protocol, which is still known as Cortex: a welcome that $welcome",
    async ({ asks, known }) => {
      const server = await fakeServer(asks, MACHINE_PROTOCOL_VERSION + 1);
      const { outward, file } = await connectedTo(server, known);
      await expect(outward.ask(null, "callTool", {}, 1_000)).rejects.toMatchObject({
        name: "CortexUnreachableError",
        message: expect.stringMatching(/needs an update/),
      });
      // Nor waited for: only an update changes it.
      await expect(outward.ready(Date.now())).resolves.toBe(false);
      expect(server.asked).toHaveLength(0);
      expect(file.stored()?.cortex).toBe(true);
      expect(outward.cortex()).toMatchObject({ url: server.url, board: server.board });
    },
  );
});
