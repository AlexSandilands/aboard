import { z } from "zod";
import { BRAND } from "./brand.ts";
import type { OperationId } from "./operations.ts";
import { userMcpServers } from "./toolRules.ts";

// Every request the board makes of a headless provider, as data: what each automation and integration asks (access,
// lockdown, an output schema, run tools, tools of its own). The call sites name their entry, the runner checks a
// request against it, and requestShapes.test.ts proves each offered provider alone runs every one
// (AGENTS.md, "No provider gaps"; ADR 0022).
// See docs/features/sail.md#the-proof-that-each-provider-runs-everything.

/** What an operation can ask of the provider that runs it. */
export const OperationNeed = z.enum([
  "outputSchema",
  "readOnly",
  "untrusted",
  "noTools",
  "userMcp",
  "runTools",
  "edit",
]);
export type OperationNeed = z.infer<typeof OperationNeed>;

/**
 * What a headless run asks of its provider, as the server builds it (sail/actions.ts) and an automation's form
 * shows it. The one place a run's shape becomes needs, so the resolver, the picker and a provider check can't drift.
 */
export interface RunShape {
  access: "edit" | "read-only" | "none";
  outputSchema?: object | boolean | null | undefined;
  /** A read-only run held apart from the user's setup (input the user trusts: a task's diff, a PR). Untrusted implies it. */
  isolated?: boolean | undefined;
  untrusted?: boolean | undefined;
  /**
   * Allow rules in Claude Code's syntax: a custom automation's own tools, a ticket import's. One that names an MCP server
   * of the user's makes the run need it (userMcp); a built-in tool's (`WebFetch`) is Claude Code's alone, and an edit
   * run elsewhere has its CLI's own tools anyway.
   */
  tools?: readonly string[] | undefined;
  /** Deny rules in Claude Code's syntax for the user's MCP tools: a ticket import's. */
  deniedTools?: readonly string[] | undefined;
  /** It is served the board's run tools (`/mcp/run`). */
  runTools?: boolean | undefined;
}

/** What a run of this shape needs of its provider. */
export function runNeeds(shape: RunShape): OperationNeed[] {
  const out: OperationNeed[] = [];
  if (shape.access === "edit") out.push("edit");
  if (shape.access === "none") out.push("noTools");
  if (shape.outputSchema) out.push("outputSchema");
  // The untrusted lockdown is an isolated read-only run and more.
  if (shape.access === "read-only" && shape.isolated && !shape.untrusted) out.push("readOnly");
  if (shape.untrusted) out.push("untrusted");
  if (shape.runTools) out.push("runTools");
  if (userMcpServers(shape.tools, BRAND.id).length > 0 || (shape.deniedTools?.length ?? 0) > 0) out.push("userMcp");
  return out;
}

/** A rule standing for whatever tools a user gives a run of their own (a custom automation's, a ticket system's). */
export const USER_TOOL = "mcp__user__tool";

export interface RequestShape {
  operation: OperationId;
  /** Where the board makes it, for the proof test's failure. */
  where: string;
  shape: RunShape;
}

/** The board's request shapes, by id. A request that names one is checked against it (requestShapeMismatch). */
export const REQUEST_SHAPES = {
  taskRun: {
    operation: "taskRun",
    where: "Start planned tasks and task sessions, run headless",
    shape: { access: "edit" },
  },
  prFix: { operation: "prFix", where: "Fix PRs (sail/automations/fixPrs.ts)", shape: { access: "edit" } },
  // Not locked down: only PRs of the board's own tasks or of people the user listed are reviewed, and the board hides
  // comments by anyone else (ADR 0055).
  prReview: {
    operation: "prReview",
    where: "Review PRs (sail/automations/reviewPrs.ts)",
    shape: { access: "read-only", isolated: true, runTools: true, outputSchema: true },
  },
  repoPrReview: {
    operation: "prReview",
    where: "Review a repository's PRs (sail/automations/repoPrs.ts)",
    shape: { access: "read-only", isolated: true, runTools: true, outputSchema: true },
  },
  // It reads PR and CI text anyone can write, through its run tools: board tools, start_task_session (ADR 0018), and its
  // pull requests and CI.
  orchestrate: {
    operation: "orchestrate",
    where: "Orchestrate (sail/automations/orchestrate.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  // Like Orchestrate: it reads text agents and people wrote, served only the board tools it uses.
  improve: {
    operation: "improve",
    where: "Dream (sail/automations/improveAutomations.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  customTask: {
    operation: "customTask",
    where: "A custom automation's agent on a task (sail/custom.ts)",
    shape: { access: "edit" },
  },
  customTaskTools: {
    operation: "customTask",
    where: "A custom automation's agent on a task, with tools of its own",
    shape: { access: "edit", tools: [USER_TOOL] },
  },
  customScheduled: {
    operation: "customDetached",
    where: "A scheduled custom automation's agent, with no task",
    shape: { access: "edit", outputSchema: true },
  },
  customScheduledTools: {
    operation: "customDetached",
    where: "A scheduled custom automation's agent, with no task, with tools of its own",
    shape: { access: "edit", outputSchema: true, tools: [USER_TOOL] },
  },
  customItem: {
    operation: "customDetached",
    where: "A custom automation's agent per check item, its text untrusted",
    shape: { access: "read-only", untrusted: true, runTools: true },
  },
  customTrustedItem: {
    operation: "customDetached",
    where: "A custom automation's agent per check item, its text trusted",
    shape: { access: "edit" },
  },
  customTrustedItemTools: {
    operation: "customDetached",
    where: "A custom automation's agent per check item, its text trusted, with tools of its own",
    shape: { access: "edit", tools: [USER_TOOL] },
  },
  // An issue's text, which anyone can write, is in the prompt.
  githubImport: {
    operation: "issueImport",
    where: "Summarising a GitHub issue or milestone (integrations/agents/headlessImport.ts)",
    shape: { access: "none", untrusted: true, outputSchema: true },
  },
  ticketImport: {
    operation: "issueImport",
    where: "Importing a ticket through the user's MCP servers (integrations/agents/headlessImport.ts)",
    shape: { access: "read-only", untrusted: true, outputSchema: true, tools: [USER_TOOL], deniedTools: [USER_TOOL] },
  },
  // The user's own question, answered from the settings list in its prompt.
  ask: {
    operation: "ask",
    where: "Ask on the settings page (integrations/settingsAsk.ts)",
    shape: { access: "none", outputSchema: true },
  },
  boardReviewer: {
    operation: "boardReviewer",
    where: "The board reviewer (integrations/agents/headlessReview.ts)",
    shape: { access: "read-only", isolated: true, outputSchema: true },
  },
  // It reads the project's checkout, whose files anyone with commit access wrote.
  projectChecklist: {
    operation: "projectChecklist",
    where: "Generating a project's checklist (integrations/projectChecklist.ts)",
    shape: { access: "read-only", isolated: true, untrusted: true, outputSchema: true },
  },
} as const satisfies Record<string, RequestShape>;

export type RequestShapeId = keyof typeof REQUEST_SHAPES;

/** The operations that never run headless, so no request shape: what runs them instead. */
export const NOT_HEADLESS: Partial<Record<OperationId, string>> = {
  launch: "a new session the user opens in their own terminal or T3 Code",
  reviewer: "a subagent of the implementing agent's own session",
};

/** Whether this version knows a request shape: a newer board may send one a machine's older runner doesn't. */
export const isRequestShapeId = (id: string): id is RequestShapeId => Object.hasOwn(REQUEST_SHAPES, id);

/** What a request of this shape needs of its provider. */
export const requestNeeds = (id: RequestShapeId): OperationNeed[] => runNeeds(REQUEST_SHAPES[id].shape);

/**
 * What an operation needs of its provider: what every one of its requests needs, and nothing for one that never runs
 * headless. A run may ask for more (a ticket import's MCP servers, a custom automation's tools).
 */
export function operationNeeds(operation: OperationId): OperationNeed[] {
  const requests = Object.values(REQUEST_SHAPES).filter((request) => request.operation === operation);
  if (requests.length === 0) return [];
  return OperationNeed.options.filter((need) => requests.every(({ shape }) => runNeeds(shape).includes(need)));
}

/** A shape's access and lockdown, as a headless run's input takes them, so the run is the shape the proof covers. */
export function requestLockdown(id: RequestShapeId): {
  access: RunShape["access"];
  isolated?: true;
  untrusted?: true;
} {
  const shape: RunShape = REQUEST_SHAPES[id].shape;
  return {
    access: shape.access,
    ...(shape.isolated ? { isolated: true as const } : {}),
    ...(shape.untrusted ? { untrusted: true as const } : {}),
  };
}

const sameNeeds = (a: readonly OperationNeed[], b: readonly OperationNeed[]) =>
  a.length === b.length && a.every((need) => b.includes(need));

/**
 * Why a request doesn't match the shape it names, or null: another operation, or other needs. A request's own tools
 * count as its shape's USER_TOOL.
 */
export function requestShapeMismatch(id: RequestShapeId, operation: OperationId, shape: RunShape): string | null {
  const entry = REQUEST_SHAPES[id];
  if (entry.operation !== operation) return `it is a ${operation} request, and ${id} is ${entry.operation}'s`;
  const asked = runNeeds(shape);
  const registered = requestNeeds(id);
  if (sameNeeds(asked, registered)) return null;
  return `it needs ${asked.join(", ") || "nothing"}, and ${id} says ${registered.join(", ") || "nothing"}`;
}
