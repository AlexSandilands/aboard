import {
  FLEET_SERVER_MOVE_RELAY_PATH,
  SERVER_MOVE_HELLO_PATH,
  SERVER_MOVE_KEY_HEADER,
  SERVER_MOVE_PROTOCOL,
  SERVER_MOVES_PATH,
  ServerMoveHello,
  ServerMoveReceiverStatus,
} from "@repo/contracts";
import type { BoardHost } from "../boards/host.ts";
import { migrationNames } from "../db/database.ts";
import type { ServerMachineRecord } from "../db/repos/serverMachines.ts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import { SERVER_SCHEMA_VERSION } from "../db/serverDatabase.ts";
import { AppError } from "../errors.ts";
import { messageOf } from "../integrations/util.ts";
import { senderDataOf, type SenderData } from "./journal.ts";
import { machinesOf, requestMachine } from "./runners.ts";

// The old Cortex's calls to the new one in a server move (docs/features/server-moves.md): over the machine's connection
// until the switch, then at its address, and how each failure is told apart.

const CALL_TIMEOUT_MS = 60_000;
/** A part shares a slow line with the others on their way, so it may take much longer than a call. */
const PART_TIMEOUT_MS = 5 * 60_000;

interface CallInit {
  json?: unknown;
  bytes?: Uint8Array<ArrayBuffer>;
  direct?: boolean;
  /** Ends the call, where the way there can. */
  signal?: AbortSignal;
}

/** The new Cortex can't be reached, or failed for a while: the step is tried again later. */
export class Unreachable extends Error {}
/** The new Cortex refused a call, with the status it answered. */
export class Refused extends AppError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super("CONFLICT", message);
  }
}
/**
 * The new Cortex knows neither this move nor its credential (401, 404): rebuilt empty, say. While rolling back, that is
 * as good as gone, so the owner can end it here.
 */
export const forgotMove = (error: unknown): boolean =>
  error instanceof Refused && (error.status === 401 || error.status === 404);

/** Whether the calls to the new Cortex go through its machine's runner after the switch too. */
export const viaRunner = (data: SenderData): boolean =>
  data.targetKind === "machine" && (data.viaRunner ?? data.signIn?.kind === "local");

export function createNewCortexCalls({ host, fetch: doFetch }: { host: BoardHost; fetch: typeof fetch }) {
  const dataOf = senderDataOf;

  const machineOf = (id: string | null | undefined): ServerMachineRecord => {
    const machine = machinesOf(host).find((m) => m.id === id);
    if (!machine) throw new AppError("NOT_FOUND", "That machine isn't one of this server's any more");
    return machine;
  };

  /** A call to the new Cortex's move API: over the machine's connection until the switch, then at its address. */
  async function call(
    move: ServerMoveRecord,
    method: string,
    path: string,
    { json: payload, bytes, direct = false, signal }: CallInit = {},
  ): Promise<Response> {
    const data = dataOf(move);
    const headers: Record<string, string> = { authorization: `Bearer ${data.key}` };
    let body: RequestInit["body"];
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(payload);
    } else if (bytes) {
      headers["content-type"] = "application/octet-stream";
      body = bytes;
    }
    const timeoutMs = bytes ? PART_TIMEOUT_MS : CALL_TIMEOUT_MS;
    let res: Response;
    try {
      // Over the machine's connection until the switch; after it at the new address, unless only its runner reaches it.
      if (data.targetKind === "machine" && (!direct || viaRunner(data))) {
        const { authorization: _key, ...rest } = headers;
        res = await requestMachine(
          host,
          machineOf(data.machineId),
          `${FLEET_SERVER_MOVE_RELAY_PATH}${path}`,
          {
            method,
            headers: { ...rest, [SERVER_MOVE_KEY_HEADER]: data.key! },
            ...(body === undefined ? {} : { body }),
          },
          timeoutMs,
        );
      } else {
        res = await doFetch(`${data.address}${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
          signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
        });
      }
    } catch (error) {
      throw new Unreachable(`The new Cortex doesn't answer: ${messageOf(error)}`);
    }
    if (res.status >= 500 && res.status !== 501) {
      throw new Unreachable(`The new Cortex answered ${res.status}: ${await errorText(res)}`);
    }
    return res;
  }

  async function errorText(res: Response): Promise<string> {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } | string } | null;
    const error = body?.error;
    return typeof error === "string" ? error : (error?.message ?? `it answered ${res.status}`);
  }

  async function json(move: ServerMoveRecord, method: string, path: string, init?: CallInit): Promise<unknown> {
    const res = await call(move, method, path, init);
    if (!res.ok) throw new Refused(res.status, await errorText(res));
    return res.status === 204 ? null : await res.json();
  }

  const remotePath = (move: ServerMoveRecord, rest = "") =>
    `${SERVER_MOVES_PATH}/${dataOf(move).remoteId ?? move.id}${rest}`;

  async function hello(move: ServerMoveRecord): Promise<ServerMoveHello> {
    const res = await call(move, "GET", SERVER_MOVE_HELLO_PATH);
    if (!res.ok)
      throw new AppError("CONFLICT", "That address doesn't take a server move: is it a Cortex, and up to date?");
    const parsed = ServerMoveHello.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AppError("CONFLICT", "That address doesn't answer as a Cortex");
    checkHello(parsed.data);
    return parsed.data;
  }

  function checkHello(answer: ServerMoveHello): void {
    if (answer.protocol !== SERVER_MOVE_PROTOCOL) {
      throw new AppError(
        "CONFLICT",
        `The new Cortex moves servers another way (protocol ${answer.protocol}, this one ${SERVER_MOVE_PROTOCOL}): update the older one`,
      );
    }
    const ours = migrationNames().at(-1)!;
    if (
      answer.serverSchema < SERVER_SCHEMA_VERSION ||
      Number.parseInt(answer.boardSchema, 10) < Number.parseInt(ours, 10)
    ) {
      throw new AppError("CONFLICT", "The new Cortex is older than this one and can't read its data: update it first");
    }
  }

  async function receiverStatus(move: ServerMoveRecord, direct = false): Promise<ServerMoveReceiverStatus> {
    return ServerMoveReceiverStatus.parse(await json(move, "GET", remotePath(move), { direct }));
  }

  return { machineOf, call, errorText, json, remotePath, hello, checkHello, receiverStatus };
}
