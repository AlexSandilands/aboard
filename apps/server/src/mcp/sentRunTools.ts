import type { Hono } from "hono";
import {
  ACTOR_HEADER,
  CallRunToolParams,
  customAutomationId,
  FindRunPrParams,
  SAIL_ACTIVE_STATUSES,
  SAIL_ACTOR,
  SAIL_IMPROVE,
  SAIL_ORCHESTRATE,
  type BridgeRequestMethod,
  type CallToolReply,
  type SailRun,
} from "@repo/contracts";
import type { AppContext } from "../app.ts";
import { AppError } from "../errors.ts";
import { asInternal } from "../http/publicGuard.ts";
import { improveRunTools } from "../sail/automations/improveAutomations.ts";
import { orchestrateRunTools } from "../sail/automations/orchestrate.ts";
import { CHECK_ITEM_BOARD_TOOLS } from "../sail/custom.ts";
import type { Services } from "../services/types.ts";
import { resolvePr } from "./hostTools.ts";
import { RUN_TOOLS_PATH } from "./runTools.ts";
import type { RunToolScope } from "./runTokens.ts";
import { toolReply } from "./shared.ts";

// The server's side of the tools of a run it sent to a machine (docs/decisions/0032-work-without-a-task-runs-on-the-projects-machine.md).
// The machine only says which run is asking. What that run may call, and in which project, is worked out here from the
// server's own record of it, for each call: so a machine can't widen it, and a run that ended gets nothing.

/** A run sent to a machine, with the project it works in. */
type SentRun = SailRun & { projectId: string; sentTo: NonNullable<SailRun["sentTo"]> };

/**
 * What each automation's runs may call here, as its action gives it to the run. Improve automations' reads of runs
 * and sessions are limited to those on the machine it was sent to, and its writes go under the run's own actor, which
 * `limitRun` holds to its cap.
 */
const TOOLS_OF: Readonly<Record<string, (run: SentRun) => Pick<RunToolScope, "board" | "host">>> = {
  [SAIL_ORCHESTRATE]: (run) => orchestrateRunTools(run.projectId),
  [SAIL_IMPROVE]: (run) => improveRunTools(run, run.sentTo.id),
};

/**
 * What a custom automation's run may call: an agent for one item a check found, in an automation that treats its items
 * as untrusted, is served the check item's board slice, as on a board (sail/custom.ts). Its other runs get no board
 * tools here.
 */
function customToolsOf(services: Services, run: SentRun): Pick<RunToolScope, "board" | "host"> | null {
  const id = customAutomationId(run.automation);
  if (!id || !run.dedupeKey.startsWith(`check:${run.projectId}:`)) return null;
  let action;
  try {
    ({ action } = services.customAutomations.get(id));
  } catch {
    return null;
  }
  if (action.kind !== "agent" || !action.check || !action.untrustedItems) return null;
  return { board: { tools: CHECK_ITEM_BOARD_TOOLS, projectId: run.projectId, actor: SAIL_ACTOR } };
}

/** How long a token for one call lives: longer than the machine waits for its answer. */
const CALL_TTL_MS = 2 * 60_000;

/** The run `machineId` names and what it may call, or CONFLICT when it isn't a run going on that machine. */
function sentRun(services: Services, machineId: string, runId: string) {
  let run: SailRun | null = null;
  try {
    run = services.sail.run(runId);
  } catch {
    // Not found: refused as any other run that isn't the machine's.
  }
  const scope =
    run?.projectId && run.sentTo
      ? (TOOLS_OF[run.automation]?.(run as SentRun) ?? customToolsOf(services, run as SentRun))
      : null;
  if (
    !run?.projectId ||
    !scope ||
    run.dryRun ||
    run.sentTo?.id !== machineId ||
    !SAIL_ACTIVE_STATUSES.includes(run.status)
  ) {
    throw new AppError("CONFLICT", "This run has ended here, so its tools answer no more: stop");
  }
  return { run, scope, projectId: run.projectId };
}

/** Answers what a run on a machine asks its server: one of its board tools, or which pull request it may read. */
export type RunCaller = (method: BridgeRequestMethod, params: unknown, machineId: string) => Promise<unknown>;

export function createRunCaller(app: Hono, ctx: AppContext): RunCaller {
  const { services } = ctx;
  return async (method, params, machineId) => {
    if (method === "findRunPr") {
      const { runId, pr } = FindRunPrParams.parse(params);
      const { projectId, scope } = sentRun(services, machineId, runId);
      if (!scope.host) throw new AppError("CONFLICT", "This run reads no pull requests");
      return resolvePr(services, projectId, pr);
    }
    const { runId, name, arguments: args } = CallRunToolParams.parse(params);
    const { run, scope } = sentRun(services, machineId, runId);
    const { board } = scope;
    if (!board?.tools.includes(name)) {
      return { text: `CONFLICT: ${name} isn't one of this run's tools`, isError: true } satisfies CallToolReply;
    }
    // Through the endpoint a run on a board calls, so a tool is bound to its project and answers the same.
    const { token, revoke } = ctx.integrations.runTools.tokens.mint(run.id, { board }, CALL_TTL_MS);
    try {
      const origin = `127.0.0.1:${ctx.config.port}`;
      const request = new Request(`http://${origin}${RUN_TOOLS_PATH}`, {
        method: "POST",
        headers: {
          host: origin,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          [ACTOR_HEADER]: board.actor,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const title = services.sail.automations().find((a) => a.key === run.automation)?.title ?? run.automation;
      return await toolReply(
        await app.request(asInternal(request, { kind: "automation", id: run.automation, name: title })),
      );
    } finally {
      revoke();
    }
  };
}
