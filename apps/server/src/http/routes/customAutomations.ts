import {
  ApplyAutomationDraftInput,
  ApproveAutomationInput,
  actionRunsCode,
  automationBundle,
  BUNDLE_SKILL_BODY_MAX,
  BundleSkill,
  CreateCustomAutomationInput,
  ImportAutomationInput,
  parseAutomationBundle,
  TestScriptInput,
  UpdateCustomAutomationInput,
  type CustomAction,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { ownerAtBrowser } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * Whether the request comes from the board's own page. On Cortex the guard already lets only the owner at a browser
 * write Sail (`OWNERS_WRITES` in publicGuard.ts). A runner has no such guard, so there browsers always sending an Origin
 * (which its guard checks is its own) while agents and scripts usually send none is the rail: not a boundary, as
 * anything on the machine can set the header.
 */
const fromPage = (c: Context, onCortex: boolean): boolean => onCortex || Boolean(c.req.header("origin"));

/** A shell command, script or check script runs whatever it says, so only the board's own page may write one. */
function assertShellFromPage(c: Context, onCortex: boolean, action: CustomAction | undefined): void {
  if (!action || !actionRunsCode(action) || fromPage(c, onCortex)) return;
  const what = action.kind === "shell" ? "Shell commands" : action.kind === "script" ? "Scripts" : "Check scripts";
  throw new AppError("VALIDATION", `${what} can only be set from the board's settings page`);
}

/**
 * Custom automations (docs/features/sail.md#custom-automations). REST only, like the rest of Sail: over MCP an
 * agent can only draft one (draft_automation), which the user reviews and imports here, so it can't define work for
 * itself or a command to run.
 */
export function registerCustomAutomationRoutes(app: Hono, { config, services, integrations }: AppContext): void {
  const custom = services.customAutomations;
  const onCortex = config.role === "cortex";

  app.get(
    "/api/sail/custom",
    handle((c) => c.json(custom.list())),
  );
  // Runs a draft script for real, so, like writing one, only the board's page may ask for it.
  app.post(
    "/api/sail/custom/test-script",
    handle(async (c) => {
      const input = await parseBody(c, TestScriptInput);
      if (!fromPage(c, onCortex)) {
        throw new AppError("VALIDATION", "Test runs can only be started from the board's settings page");
      }
      return c.json(await custom.testScript(input));
    }),
  );
  app.post(
    "/api/sail/custom",
    handle(async (c) => {
      const input = await parseBody(c, CreateCustomAutomationInput);
      assertShellFromPage(c, onCortex, input.action);
      return c.json(custom.create(input), 201);
    }),
  );
  // A shared file (docs/features/sail.md#sharing-automations): the definition without the sharer's projects, epic and slot
  // tools, and the skill it names when that is one of the user's own.
  // Where a scheduled automation runs: the board, or a connected machine (fleet.md#sail-on-the-machine).
  app.put(
    "/api/sail/custom/:id/machine",
    handle(async (c) => {
      const { machineId } = await parseBody(c, z.object({ machineId: z.string().min(1).nullable() }));
      if (machineId && integrations.fleet.can(machineId, "sail") === false) {
        throw new AppError(
          "CONFLICT",
          `${services.fleet.get(machineId).name} runs a version from before Sail ran on machines; update it first`,
        );
      }
      return c.json(custom.setMachine(idParam(c), machineId));
    }),
  );
  // The skill comes from the board's skills; one the board doesn't hold (the user's own, on a machine) is read from the
  // machine `machineId` names, which the share dialog asks for. Without one, the file goes without it. Reading a machine
  // is the owner's, at a browser, as browsing its folders is: what is on its disk is the user's.
  app.get(
    "/api/sail/custom/:id/export",
    handle(async (c) => {
      const { machineId } = parseQuery(c, z.object({ machineId: z.string().min(1).optional() }));
      const automation = custom.get(idParam(c));
      const name = automation.action.kind === "agent" ? automation.action.skill : "";
      const held = name ? services.skills.find(name) : null;
      let body = held?.body ?? null;
      if (name && !held && machineId) {
        if (!ownerAtBrowser(c)) {
          return forbidden(c, "Only the owner can read a skill from a machine, signed in with a browser");
        }
        const read = await integrations.skillSyncs.read(machineId, name);
        if (!read) throw new AppError("NOT_FOUND", `${services.fleet.get(machineId).name} has no skill called ${name}`);
        body = read.body;
      }
      const skill =
        body && body.length <= BUNDLE_SKILL_BODY_MAX ? BundleSkill.safeParse({ name: held?.name ?? name, body }) : null;
      return c.json(automationBundle(automation, skill?.success ? skill.data : null));
    }),
  );
  app.post(
    "/api/sail/custom/import",
    handle(async (c) => {
      const input = await parseBody(c, ImportAutomationInput);
      // A file's shell command or script runs on this machine, so, as when writing one by hand, only the board's page may import it.
      const parsed = parseAutomationBundle(input.bundle);
      if (parsed.ok) assertShellFromPage(c, onCortex, parsed.bundle.action);
      // A skill goes to every machine and into every later session there, so it is held to the same rail.
      if (parsed.ok && parsed.bundle.skill && input.installSkill && !fromPage(c, onCortex)) {
        throw new AppError("VALIDATION", "Skills can only be installed from the board's settings page");
      }
      return c.json(custom.importBundle(input), 201);
    }),
  );
  // Drafts agents wrote (docs/features/sail.md#drafts). Reading and dismissing one saves nothing; importing goes
  // through the import route above, with its guards, and deletes the draft.
  app.get(
    "/api/sail/drafts",
    handle((c) => c.json(custom.drafts())),
  );
  app.get(
    "/api/sail/drafts/:id",
    handle((c) => c.json(custom.getDraft(idParam(c)))),
  );
  // A draft that replaces an automation, applied in place. The same rails as an import: its scripts and skill run as the
  // user, so only the board's page may apply one that has them.
  app.post(
    "/api/sail/drafts/:id/apply",
    handle(async (c) => {
      const input = await parseBody(c, ApplyAutomationDraftInput);
      const { bundle } = custom.getDraft(idParam(c));
      assertShellFromPage(c, onCortex, bundle.action);
      if (bundle.skill && input.installSkill && !fromPage(c, onCortex)) {
        throw new AppError("VALIDATION", "Skills can only be installed from the board's settings page");
      }
      return c.json(custom.applyDraft(idParam(c), input));
    }),
  );
  app.delete(
    "/api/sail/drafts/:id",
    handle((c) => {
      custom.dismissDraft(idParam(c));
      return noContent(c);
    }),
  );
  // What an agent asks for on a cloud board (docs/features/cortex.md#automations-agents-write): null when nothing waits.
  app.get(
    "/api/sail/custom/:id/request",
    handle((c) => c.json(services.automationRequests.get(idParam(c)))),
  );
  app.post(
    "/api/sail/custom/:id/approve",
    handle(async (c) => {
      const { version } = await parseBody(c, ApproveAutomationInput);
      assertShellFromPage(c, onCortex, services.automationRequests.get(idParam(c))?.next.action);
      return c.json(services.automationRequests.approve(idParam(c), version));
    }),
  );
  app.delete(
    "/api/sail/custom/:id/request",
    handle((c) => {
      services.automationRequests.dismiss(idParam(c));
      return noContent(c);
    }),
  );
  app.patch(
    "/api/sail/custom/:id",
    handle(async (c) => {
      const input = await parseBody(c, UpdateCustomAutomationInput);
      // Any change to a shell or script automation changes what runs or when.
      assertShellFromPage(c, onCortex, input.action ?? custom.get(idParam(c)).action);
      return c.json(custom.update(idParam(c), input));
    }),
  );
  app.delete(
    "/api/sail/custom/:id",
    handle((c) => {
      custom.delete(idParam(c));
      return noContent(c);
    }),
  );
}
