import {
  CLI_KEY_PATH,
  COMMANDS_PATH,
  CommandAnswerInput,
  MAX_COMMAND_WAIT_S,
  RunCommandInput,
  type CommandReply,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import type { CommandCaller } from "../../commands/types.ts";
import { AppError } from "../../errors.ts";
import { requesterOf } from "../../services/requester.ts";
import { deviceOf, fromPage, isLocalOwner, ownerAsking } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { errorResponse, handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/** Ten screenshots of 5 MB, in base64, and the rest of the call. */
const MAX_BODY = 72 * 1024 * 1024;

const LookQuery = z.object({
  wait: z.coerce.number().int().min(0).max(MAX_COMMAND_WAIT_S).optional(),
  agent: z.string().max(60).optional(),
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

const NOT_A_TERMINAL = "Commands are the command line's. A page does what it does at its own addresses";

/**
 * The commands (docs/features/cli.md, ADR 0061), the same at every board's address. What each caller may do is
 * `commands/index.ts`'s to say. The yes takes the owner at a device that can manage Cortex (managePaths.ts).
 */
export function registerCommandRoutes(app: Hono, { config, server, services }: AppContext): void {
  if (!server || config.role !== "cortex") return;
  const commands = () => server.commands();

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
      const refused = server.serverMoves()?.devicesRefusal("revoke") ?? null;
      if (refused) throw new AppError("CONFLICT", refused);
      services.devices.revoke(device.id);
      server.boards.credentialRevoked(device.id);
      server.serverMoves()?.revoked();
      return noContent(c);
    }),
  );
}
