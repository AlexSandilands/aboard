import {
  type ApiErrorCode,
  CLI_KEY_PATH,
  COMMANDS_PATH,
  CommandAnswerInput,
  MAX_AGENT_NAME,
  MAX_COMMAND_WAIT_S,
  RunCommandInput,
  type CommandReply,
  FollowCommandParams,
  MachineCommandParams,
  MachineCommandReply,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import type { Commands } from "../../commands/index.ts";
import type { CommandCaller } from "../../commands/types.ts";
import { AppError } from "../../errors.ts";
import { CortexUnreachableError } from "../../fleet/runner/cortexLink.ts";
import { messageOf } from "../../integrations/util.ts";
import type { ServerMoves } from "../../serverMoves/index.ts";
import { endDevice } from "../../services/access/deviceList.ts";
import type { DevicesService } from "../../services/access/devices.ts";
import { requesterOf } from "../../services/requester.ts";
import { deviceOf, fromPage, isLocalOwner, ownerAsking } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { errorResponse, handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/** Ten screenshots of 5 MB, in base64, and the rest of the call. */
const MAX_BODY = 72 * 1024 * 1024;

const LookQuery = z.object({
  wait: z.coerce.number().int().min(0).max(MAX_COMMAND_WAIT_S).optional(),
  agent: z.string().trim().min(1).max(MAX_AGENT_NAME).optional(),
});

/**
 * Who runs a command: the owner's terminal, or an agent. An agent's own credential is always an agent's, whatever it
 * says; a terminal's is unless it says that an agent asks (ADR 0061). Null for a page: what it may do is its routes'.
 */
function callerOf(c: Context, agent: string | undefined): CommandCaller | null {
  const device = deviceOf(c);
  if (!device) return null;
  const local = isLocalOwner(device);
  if (device.kind === "browser" && (!local || fromPage(c))) return null;
  const where = local ? "this computer" : device.name;
  const isAgent = device.kind === "client" || agent !== undefined;
  return {
    agent: isAgent,
    name: (agent !== undefined ? `${agent} on ${where}` : local ? "This computer" : device.name).slice(0, 64),
    requester: requesterOf(device),
    deviceId: local ? null : device.id,
  };
}

/** All of it the server's: these answer at the address of a board that can't be opened too. */
export interface CommandRouteDeps {
  commands: () => Commands;
  devices: Pick<DevicesService, "revoke">;
  serverMoves: () => Pick<ServerMoves, "devicesRefusal" | "revoked"> | null;
  /** A credential was revoked: what is connected with it is cut off. */
  credentialRevoked: (deviceId: string) => void;
}

const NOT_A_TERMINAL = "Commands are the command line's. A page does what it does at its own addresses";

/**
 * The commands (docs/features/cli.md, ADR 0061), the same at every board's address. What each caller may do is
 * `commands/index.ts`'s to say. The yes takes the owner at a device that can manage Cortex (managePaths.ts).
 */
export function registerCommandRoutes(
  app: Hono,
  { commands, devices, serverMoves, credentialRevoked }: CommandRouteDeps,
): void {
  app.post(
    COMMANDS_PATH,
    bodyLimit({
      maxSize: MAX_BODY,
      onError: (c) => errorResponse(c, new AppError("VALIDATION", "That is too much to send at once")),
    }),
    handle(async (c) => {
      const input = await parseBody(c, RunCommandInput);
      const caller = callerOf(c, input.agent);
      if (!caller) return forbidden(c, NOT_A_TERMINAL);
      return c.json((await commands().run(input, caller)) satisfies CommandReply);
    }),
  );
  app.get(
    `${COMMANDS_PATH}/:id`,
    handle(async (c) => {
      const { wait = 0, agent } = parseQuery(c, LookQuery);
      const caller = callerOf(c, agent);
      if (!caller) return forbidden(c, NOT_A_TERMINAL);
      return c.json((await commands().look(idParam(c), caller, wait * 1000)) satisfies CommandReply);
    }),
  );
  app.post(
    `${COMMANDS_PATH}/:id/answer`,
    handle(async (c) => {
      const { yes } = await parseBody(c, CommandAnswerInput);
      return c.json(commands().answer(idParam(c), yes, ownerAsking(c)));
    }),
  );
  // Signing out: a terminal ends its own key, and no other.
  app.delete(
    CLI_KEY_PATH,
    handle((c) => {
      const device = deviceOf(c);
      if (device?.kind !== "cli") return forbidden(c, "Only a computer's command line ends its key here");
      const refused = serverMoves()?.devicesRefusal("revoke") ?? null;
      if (refused) throw new AppError("CONFLICT", refused);
      endDevice({ devices, credentialRevoked, revoked: () => serverMoves()?.revoked() }, device.id);
      return noContent(c);
    }),
  );
}

/** Longer than Cortex holds an answer back, and than `MAX_COMMAND_WAIT_S`. */
const PASS_ON_WITHIN_MS = 45_000;

/**
 * On a runner (docs/features/cli.md#agents): what an agent's command line here asks goes on to the Cortex this machine
 * works for, over the connection it has. Whoever asks here is an agent to Cortex: the machine's credential is no person's.
 */
export function registerRunnerCommandRoutes(app: Hono, ctx: AppContext): void {
  if (ctx.config.role !== "runner") return;
  const passOn = async (c: Context, method: "runCommand" | "followCommand", params: unknown): Promise<Response> => {
    if (fromPage(c)) return forbidden(c, NOT_A_TERMINAL);
    const cortex = ctx.runner?.cortex() ?? null;
    if (!cortex) throw new AppError("CONFLICT", "This machine isn't connected to a Cortex, so no command can run");
    let answer: MachineCommandReply;
    try {
      answer = MachineCommandReply.parse(await cortex.ask(method, params, PASS_ON_WITHIN_MS));
    } catch (error) {
      if (!(error instanceof CortexUnreachableError)) {
        // What a Cortex from before commands says of a question it doesn't know.
        const old = messageOf(error).includes(`doesn't know "${method}"`);
        throw new AppError(
          "CONFLICT",
          old ? `Cortex at ${cortex.url} is too old to run commands. Update it first` : messageOf(error),
        );
      }
      const away = `Cortex at ${cortex.url} can't be reached from this machine now`;
      const message =
        method === "followCommand"
          ? away
          : error.sent
            ? `The answer of Cortex at ${cortex.url} was lost, so the command may have run. Look before you run it again`
            : `${away}, so nothing was run. Try again in a minute`;
      // As a server that starts answers (server.ts): the command line goes on following a command over it.
      return c.json({ error: { code: "UNAVAILABLE", message } }, 503);
    }
    if ("refused" in answer) throw new AppError(answer.refused.code as ApiErrorCode, answer.refused.message);
    return c.json(answer.reply);
  };
  app.post(
    COMMANDS_PATH,
    bodyLimit({
      maxSize: MAX_BODY,
      onError: (c) => errorResponse(c, new AppError("VALIDATION", "That is too much to send at once")),
    }),
    handle(async (c) => {
      const input = await parseBody(c, RunCommandInput);
      const params = MachineCommandParams.parse({ ...input, agent: input.agent ?? "agent" });
      return passOn(c, "runCommand", params);
    }),
  );
  app.get(
    `${COMMANDS_PATH}/:id`,
    handle((c) => {
      const { wait = 0 } = parseQuery(c, LookQuery);
      return passOn(c, "followCommand", FollowCommandParams.parse({ id: idParam(c), waitS: wait }));
    }),
  );
}
