import { basename } from "node:path";
import {
  BoardUpload,
  BRAND,
  claimOf,
  CLI_KEY_PATH,
  CommandReply,
  COMMAND_CLAIM_HEADER,
  COMMAND_FILES_PATH,
  commandFilePartPath,
  commandFilePath,
  COMMANDS_PATH,
  commandRunPath,
  Health,
  UpdatingHealth,
  MAX_COMMAND_WAIT_S,
  type RunCommandInput,
  type StartBoardUpload,
} from "@repo/contracts";
import { z } from "zod";
import { CliError, EXIT, type Cli } from "./cli.ts";
import type { Target } from "./target.ts";

// What the command line asks Cortex, or this computer's runner, which passes it on. It decides nothing itself (ADR 0061).

/** Longer than Cortex holds back an answer, on a slow connection. */
const ANSWER_WITHIN_MS = 90_000;
/** A part of a file, on a slow connection. */
const SENT_WITHIN_MS = 5 * 60_000;
const HEALTH_WITHIN_MS = 10_000;

const Refusal = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export const unreachable = (url: string, why: string): CliError =>
  new CliError(`Can't reach Cortex at ${url}: ${why}`, { exit: EXIT.unreachable, code: "UNREACHABLE" });

const notSignedIn = (url: string, key: string | null): CliError =>
  new CliError(
    key
      ? `This computer isn't signed in to ${url} any more: its key was ended, or wasn't used for 90 days. Sign in again with \`${BRAND.id} login ${url}\``
      : `This computer isn't signed in to ${url}. Sign in with \`${BRAND.id} login ${url}\``,
    {
      exit: EXIT.unreachable,
      code: "NOT_SIGNED_IN",
    },
  );

/** Whether Cortex may answer in a moment: it can't be reached, or it says itself that it is starting. */
export const isAway = (error: unknown): error is CliError =>
  error instanceof CliError && (error.code === "UNREACHABLE" || error.code === "UNAVAILABLE");

/** What went wrong with a connection, without the layers `fetch` puts around it. */
export function whyOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.name === "TimeoutError") return "it didn't answer in time";
  const cause = error.cause as { code?: string; message?: string } | undefined;
  switch (cause?.code) {
    case "ECONNREFUSED":
      return "nothing answers at that address";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "that name wasn't found";
    default:
      return cause?.message || cause?.code || error.message;
  }
}

/** Our server is there, and can't answer until its update is done. */
export class BeingUpdatedError extends Error {
  constructor() {
    super("it is being updated. Try again in a few minutes");
  }
}

/** Who answers at an address; null when it isn't one of our servers. Throws when nobody does, or not before its update is done. */
export async function healthOf(cli: Cli, url: string, withinMs = HEALTH_WITHIN_MS): Promise<Health | null> {
  const res = await cli.fetch(`${url}/api/health`, { redirect: "manual", signal: AbortSignal.timeout(withinMs) });
  const body: unknown = await res.json().catch(() => null);
  if (UpdatingHealth.safeParse(body).data?.id === BRAND.id) throw new BeingUpdatedError();
  const read = Health.safeParse(body);
  return read.success && read.data.id === BRAND.id ? read.data : null;
}

export interface Client {
  /** `always`: after Ctrl-C too, to take back what was asked. */
  run(input: RunCommandInput, options?: { always?: boolean }): Promise<CommandReply>;
  /** How a run is doing, once that changed or `waitS` went by. Here and below, `id` may have its claim (`claimedRun`). */
  look(id: string, waitS?: number): Promise<CommandReply>;
  /** Starts sending a file ahead of the command that will name it. */
  startFile(input: StartBoardUpload): Promise<BoardUpload>;
  sendPart(id: string, index: number, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  /** The file a command that is done gave. `bytes`: how long it is, where that was said. */
  download(id: string): Promise<{ name: string; bytes: number | null; body: ReadableStream<Uint8Array> }>;
  /** Ends the key it signs in with. */
  endKey(): Promise<void>;
}

export function createClient(cli: Cli, target: Pick<Target, "url" | "key" | "agent" | "via">): Client {
  const ask = async (
    path: string,
    init: {
      method?: string;
      json?: unknown;
      bytes?: Uint8Array<ArrayBuffer>;
      always?: boolean;
      file?: boolean;
      claim?: string | undefined;
    } = {},
  ): Promise<Response> => {
    let res: Response;
    // A file takes as long as it takes, once it has begun.
    const slow = new AbortController();
    const timer = setTimeout(
      () => slow.abort(new DOMException("It took too long", "TimeoutError")),
      init.bytes ? SENT_WITHIN_MS : ANSWER_WITHIN_MS,
    );
    try {
      res = await cli.fetch(`${target.url}${path}`, {
        method: init.method ?? "GET",
        headers: {
          ...(target.key ? { authorization: `Bearer ${target.key}` } : {}),
          ...(init.json === undefined ? {} : { "content-type": "application/json" }),
          ...(init.bytes ? { "content-type": "application/octet-stream" } : {}),
          ...(init.claim ? { [COMMAND_CLAIM_HEADER]: init.claim } : {}),
        },
        ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
        ...(init.bytes ? { body: init.bytes } : {}),
        // A key goes to the address it was made for, and nowhere that sends it on to.
        redirect: "manual",
        signal: AbortSignal.any([slow.signal, ...(init.always ? [] : [cli.interrupted])]),
      });
    } catch (error) {
      // First, as it would keep the command line from ending.
      clearTimeout(timer);
      if (cli.interrupted.aborted && !init.always)
        throw new CliError("Stopped before Cortex answered. If it changes something, `history` says whether it ran", {
          exit: EXIT.interrupted,
          code: "INTERRUPTED",
        });
      throw unreachable(target.url, whyOf(error));
    }
    if (init.file && res.ok) clearTimeout(timer);
    else timer.unref();
    if (res.ok) return res;
    if (res.status >= 300 && res.status < 400) {
      throw unreachable(target.url, `it sends to ${res.headers.get("location") ?? "another address"}. Sign in there`);
    }
    const refusal = Refusal.safeParse(await res.json().catch(() => null));
    if (res.status === 401) throw notSignedIn(target.url, target.key);
    if (refusal.success) {
      const { code, message } = refusal.data.error;
      throw new CliError(message, { code, exit: code === "UNAVAILABLE" ? EXIT.unreachable : EXIT.failed });
    }
    if (res.status === 404) {
      throw new CliError(
        `${target.via === "runner" ? "The runner on this computer" : `Cortex at ${target.url}`} is too old to run commands. Update it first`,
        { code: "TOO_OLD" },
      );
    }
    throw unreachable(target.url, `it answered ${res.status}`);
  };
  const replied = async (res: Response): Promise<CommandReply> => {
    const reply = CommandReply.safeParse(await res.json().catch(() => null));
    if (reply.success) return reply.data;
    throw new CliError("Cortex's answer isn't one this version reads. Update the command line", { code: "TOO_OLD" });
  };
  const withAgent = (path: string): string =>
    target.agent ? `${path}?${new URLSearchParams({ agent: target.agent }).toString()}` : path;
  const agent: { agent?: string } = target.agent ? { agent: target.agent } : {};
  return {
    run: async (input, { always = false } = {}) =>
      replied(await ask(COMMANDS_PATH, { method: "POST", json: { ...input, ...agent }, always })),
    look: async (named, waitS = 0) => {
      const { id, claim } = claimOf(named);
      const query = new URLSearchParams({ wait: String(Math.min(waitS, MAX_COMMAND_WAIT_S)) });
      if (target.agent) query.set("agent", target.agent);
      return replied(await ask(`${commandRunPath(id)}?${query.toString()}`, { claim }));
    },
    startFile: async (input) =>
      BoardUpload.parse(await (await ask(withAgent(COMMAND_FILES_PATH), { method: "POST", json: input })).json()),
    sendPart: async (id, index, bytes) => {
      await ask(withAgent(commandFilePartPath(id, index)), { method: "PUT", bytes });
    },
    download: async (named) => {
      const { id, claim } = claimOf(named);
      const res = await ask(withAgent(commandFilePath(id)), { file: true, claim });
      const called = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "";
      const bytes = Number(res.headers.get("content-length") ?? Number.NaN);
      return {
        // Its name is what somebody called it: only the last part, so it can't lead to another folder.
        name: basename(called.replaceAll("\\", "/")) || "download",
        bytes: Number.isFinite(bytes) ? bytes : null,
        body: res.body ?? new Blob([]).stream(),
      };
    },
    endKey: async () => {
      await ask(CLI_KEY_PATH, { method: "DELETE" });
    },
  };
}
