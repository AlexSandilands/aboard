import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { APP_REQUEST_MAX, AppRequest, BRAND, type AppAnswer, type AppPlace } from "@repo/contracts";

// The way in for the command line on this computer (ADR 0062): a Unix socket in a folder only this user can open, or a
// named pipe on Windows. It reads one line, checks it is one of the app's commands, and writes one line back.

export interface ControlSocketOptions {
  place: AppPlace;
  /** Does what was asked. What it throws is answered as a failure. */
  answer: (request: AppRequest) => Promise<AppAnswer>;
  /** How long a caller has to say what it wants. */
  requestMs?: number;
}

export interface ControlSocket {
  /** Stops listening and takes the socket away. */
  close: () => Promise<void>;
}

/** So that a program that opens connections and says nothing can't pile them up. */
const MAX_CONNECTIONS = 16;
const REQUEST_MS = 5_000;
/** How long another app has to answer before its socket counts as left behind. */
const PROBE_MS = 2_000;

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;
const windows = process.platform === "win32";

/** Starts listening. Throws, with why, when the folder isn't the user's alone or another app has the socket. */
export async function openControlSocket(options: ControlSocketOptions): Promise<ControlSocket> {
  const { place } = options;
  ownFolder(place.dir);
  const open = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    serve(socket, options);
  });
  server.maxConnections = MAX_CONNECTIONS;
  if (windows) {
    // Another user's program could take a name it knows before the app does. This one is only in the user's own folder.
    const pipe = `\\\\.\\pipe\\${BRAND.id}-app-${randomUUID()}`;
    await listen(server, pipe);
    writeFileSync(place.pipeFile, pipe, { mode: 0o600 });
    return { close: () => close(server, open).then(() => removePipeFile(place.pipeFile, pipe)) };
  }
  await listenOnSocket(server, place.socket);
  chmodSync(place.socket, 0o600);
  // Node removes a socket it listened on.
  return { close: () => close(server, open) };
}

/** Makes the folder, or checks the one that is there: a real one, this user's, closed to everybody else. */
function ownFolder(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const found = lstatSync(dir);
  if (!found.isDirectory()) throw new Error(`${dir} isn't a folder`);
  // Windows keeps other users out of a home folder by its own rights, which these bits don't show.
  if (windows) return;
  if (found.uid !== process.getuid?.()) throw new Error(`${dir} belongs to another user`);
  if ((found.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      // Nothing to do about one connection that failed; without a listener it would end the app.
      server.on("error", (error) => console.error(`[${BRAND.id}] control socket:`, error));
      resolve();
    });
  });
}

async function listenOnSocket(server: Server, path: string): Promise<void> {
  try {
    await listen(server, path);
  } catch (error) {
    if (codeOf(error) !== "EADDRINUSE") throw error;
    if (await answers(path)) throw new Error(`another app answers on ${path}`, { cause: error });
    // Left by an app that crashed. Anything but a socket was put there by somebody, and stays.
    if (!lstatSync(path).isSocket()) throw new Error(`${path} isn't a socket`, { cause: error });
    rmSync(path);
    await listen(server, path);
  }
}

/** Whether anything listens on a socket. One that can't be told is taken to be in use. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    const done = (inUse: boolean) => {
      clearTimeout(timer);
      probe.destroy();
      resolve(inUse);
    };
    const timer = setTimeout(() => done(true), PROBE_MS);
    probe.once("connect", () => done(true));
    probe.once("error", (error) => done(!["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(codeOf(error) ?? "")));
  });
}

function removePipeFile(file: string, pipe: string): void {
  try {
    if (readFileSync(file, "utf8") === pipe) rmSync(file);
  } catch {
    // Gone already, or it stays: a name nothing listens on says the app isn't running.
  }
}

/** Closes the connections too: the server waits for them otherwise. */
function close(server: Server, open: Set<Socket>): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    for (const socket of open) socket.destroy();
  });
}

function serve(socket: Socket, { answer, requestMs = REQUEST_MS }: ControlSocketOptions): void {
  let text = "";
  let heard = false;
  // A caller that went away is no problem of the app's.
  socket.on("error", () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), requestMs);
  socket.on("close", () => clearTimeout(timer));
  const reply = (said: AppAnswer) => {
    if (!socket.destroyed) socket.end(`${JSON.stringify(said)}\n`, () => socket.destroy());
  };
  const hear = (line: string) => {
    if (heard) return;
    heard = true;
    clearTimeout(timer);
    const read = readRequest(line);
    if ("refused" in read) return reply(read.refused);
    answer(read.request).then(reply, (error: unknown) => {
      console.error(`[${BRAND.id}] ${read.request.command}:`, error);
      reply(refuse("FAILED", error instanceof Error ? error.message : String(error)));
    });
  };
  socket.setEncoding("utf8");
  socket.on("data", (part: string) => {
    if (heard) return;
    text += part;
    const end = text.indexOf("\n");
    if (end >= 0 ? end > APP_REQUEST_MAX : text.length > APP_REQUEST_MAX) hear("");
    else if (end >= 0) hear(text.slice(0, end));
  });
  socket.on("end", () => {
    if (!heard) socket.destroy();
  });
}

export const refuse = (code: string, error: string): AppAnswer => ({ ok: false, code, error: error.slice(0, 1000) });

/** A line as one of the app's commands, or what is wrong with it. */
export function readRequest(line: string): { request: AppRequest } | { refused: AppAnswer } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { refused: refuse("INVALID", "The app takes one line of JSON.") };
  }
  const parsed = AppRequest.safeParse(value);
  if (parsed.success) return { request: parsed.data };
  const named = (value as { command?: unknown } | null)?.command;
  const known = AppRequest.options.some((o) => o.shape.command.value === named);
  const [issue] = parsed.error.issues;
  return {
    refused: known
      ? refuse(
          "INVALID",
          `${BRAND.name} v${BRAND.version} doesn't take that: ${issue?.message ?? "unknown"}. If the command line is newer, update the app`,
        )
      : refuse(
          "UNKNOWN",
          `${BRAND.name} v${BRAND.version} doesn't have that command. If the command line is newer, update the app`,
        ),
  };
}
