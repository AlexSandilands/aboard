import { StringDecoder } from "node:string_decoder";
import { spawnCli } from "../agents/claudeCli.ts";
import { killTree, liveGroups } from "../processTree.ts";

// An Agent Client Protocol connection (https://agentclientprotocol.com): JSON-RPC 2.0, one message per line, on an
// agent's stdin and stdout, with the board as the client. Plain protocol code: what the board answers and when is the
// driver's (driver.ts), and nothing here knows which agent it talks to.

/** How long an agent gets to exit after SIGTERM before it is killed. */
const FORCE_KILL_MS = 2000;
/** The most of the agent's stderr kept, for an error that names why it stopped. */
const MAX_STDERR = 4000;

/** A JSON-RPC error the agent answered with. */
export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly method: string,
  ) {
    super(message);
  }
}

/** The agent's process ended before it answered a request. */
export class AcpExitError extends Error {
  constructor(
    readonly code: number | null,
    readonly stderr: string,
    readonly method: string,
  ) {
    super(`exited${code === null ? "" : ` with code ${code}`} before answering ${method}`);
  }
}

export interface AcpMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Answers a request the agent sends the client; a thrown AcpError goes back as its error. */
export type AcpRequestHandler = (method: string, params: unknown) => unknown;

export interface AcpConnection {
  /** Sends a request and waits for its answer. Rejects with AcpError, or AcpExitError if the agent exits first. */
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  notify(method: string, params: unknown): void;
  /** The agent's exit: its code (null for a signal) and the end of its stderr. */
  readonly exited: Promise<{ code: number | null; stderr: string }>;
  /** Ends the agent and everything it started: SIGTERM, then SIGKILL if it hasn't exited. */
  close(): void;
}

export interface AcpStartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Each notification the agent sends (`session/update`). */
  onNotification: (method: string, params: unknown) => void;
  /** Each request the agent sends (`session/request_permission`). One that throws a plain Error gets -32603. */
  onRequest: AcpRequestHandler;
}

/** Starts the agent and connects to it. Throws when it can't be started. */
export function startAcp(exe: string, args: readonly string[], opts: AcpStartOptions): AcpConnection {
  const { child, group } = spawnCli(exe, args, {
    cwd: opts.cwd,
    env: opts.env,
  });
  let stderr = "";
  let exited = false;
  let forceKill: NodeJS.Timeout | undefined;
  let nextId = 1;
  const pending = new Map<
    number,
    {
      method: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }
  >();

  const exitedPromise = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const done = (code: number | null) => {
      if (exited) return;
      exited = true;
      clearTimeout(forceKill);
      if (group !== undefined) liveGroups.delete(group);
      for (const [, waiting] of pending) waiting.reject(new AcpExitError(code, stderr.trim(), waiting.method));
      pending.clear();
      resolve({ code, stderr: stderr.trim() });
    };
    child.once("close", (code) => done(code));
    // A failed spawn (ENOENT) emits error and no close.
    child.once("error", (error) => {
      stderr += `${error.message}\n`;
      done(null);
    });
  });

  const write = (message: AcpMessage) => {
    if (exited || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };

  const answer = async (message: AcpMessage) => {
    try {
      const result = await opts.onRequest(message.method!, message.params);
      write({ jsonrpc: "2.0", id: message.id ?? null, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpError ? error.code : -32603;
      write({
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: {
          code,
          message: error instanceof Error ? error.message : "internal error",
        },
      });
    }
  };

  const receive = (line: string) => {
    let message: AcpMessage;
    try {
      message = JSON.parse(line) as AcpMessage;
    } catch {
      // A line that isn't JSON (a warning on stdout) isn't a message.
      return;
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) opts.onNotification(message.method, message.params);
      else void answer(message);
      return;
    }
    if (typeof message.id !== "number") return;
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(new AcpError(message.error.code, message.error.message, waiting.method));
    else waiting.resolve(message.result);
  };

  const decoder = new StringDecoder("utf8");
  let partial = "";
  child.stdout.on("data", (chunk: Buffer) => {
    const lines = (partial + decoder.write(chunk)).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) receive(line);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-MAX_STDERR);
  });
  // The agent may exit while a write is in flight.
  child.stdin.on("error", () => {});

  return {
    request<T>(method: string, params: unknown): Promise<T> {
      if (exited) return Promise.reject(new AcpExitError(null, stderr.trim(), method));
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          method,
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        write({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method, params) {
      write({ jsonrpc: "2.0", method, params });
    },
    exited: exitedPromise,
    close() {
      if (exited) return;
      child.stdin.end();
      killTree(child);
      forceKill = setTimeout(() => killTree(child, true), FORCE_KILL_MS);
      forceKill.unref();
    },
  };
}
