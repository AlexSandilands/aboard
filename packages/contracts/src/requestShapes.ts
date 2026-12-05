import type { AgentHarness } from "./agentSessions.ts";
import { type OperationId, type OperationNeed, runNeeds, type RunShape } from "./operations.ts";

// Every request the board makes of a headless provider, as data: what each automation and integration asks (access,
// untrusted text, an output schema, run tools, tools of its own). The call sites name their entry, the runner checks a
// request against it, and requestShapes.test.ts proves each offered provider alone runs every one, or the pair is on
// NOT_YET with the task that removes it (AGENTS.md, "No provider gaps"; ADR 0022).
// See docs/features/autopilot.md#the-proof-that-each-provider-runs-everything.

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
  prFix: { operation: "prFix", where: "Fix PRs (autopilot/automations/fixPrs.ts)", shape: { access: "edit" } },
  prReview: {
    operation: "prReview",
    where: "Review PRs (autopilot/automations/reviewPrs.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  repoPrReview: {
    operation: "prReview",
    where: "Review a repository's PRs (autopilot/automations/repoPrs.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  orchestrate: {
    operation: "orchestrate",
    where: "Orchestrate (autopilot/automations/orchestrate.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  improve: {
    operation: "improve",
    where: "Improve automations (autopilot/automations/improveAutomations.ts)",
    shape: { access: "read-only", untrusted: true, runTools: true, outputSchema: true },
  },
  digest: { operation: "digest", where: "The digest (autopilot/digest.ts)", shape: { access: "none" } },
  customTask: {
    operation: "customTask",
    where: "A custom automation's agent on a task (autopilot/custom.ts)",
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
  githubImport: {
    operation: "issueImport",
    where: "Summarising a GitHub issue or milestone (integrations/headlessImport.ts)",
    shape: { access: "none", untrusted: true, outputSchema: true },
  },
  ticketImport: {
    operation: "issueImport",
    where: "Importing a ticket through the user's MCP servers (integrations/headlessImport.ts)",
    shape: { access: "read-only", untrusted: true, outputSchema: true, tools: [USER_TOOL], deniedTools: [USER_TOOL] },
  },
  ask: {
    operation: "ask",
    where: "Ask on the settings page (integrations/settingsAsk.ts)",
    shape: { access: "none", outputSchema: true },
  },
  boardReviewer: {
    operation: "boardReviewer",
    where: "The board reviewer (integrations/headlessReview.ts)",
    shape: { access: "read-only", isolated: true, outputSchema: true },
  },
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

/** A provider that can't yet run a request shape, and the task that makes it. */
export interface NotYet {
  harness: AgentHarness;
  shape: RequestShapeId;
  /** The board task that removes the entry, as "#283". */
  task: string;
}

/** The shapes whose tools are the user's own, which only Claude Code's tool rules hold a run to until #285. */
const USER_TOOL_SHAPES = [
  "customTaskTools",
  "customScheduledTools",
  "customTrustedItemTools",
  "ticketImport",
] as const satisfies readonly RequestShapeId[];

/**
 * The pairs an offered provider can't run yet, each with the task that removes it. A developer's list, not something a
 * user accepts: it must be empty when epic #282 ends, and an entry whose pair now runs fails the proof test.
 */
export const NOT_YET: readonly NotYet[] = [
  ...USER_TOOL_SHAPES.flatMap((shape) =>
    (["codex", "antigravity"] as const).map((harness) => ({ harness, shape, task: "#285" })),
  ),
  // agy's file tools write whatever mode it runs in, and it can't be given the run's tools yet: #283 drives it over ACP.
  ...(
    [
      "prReview",
      "repoPrReview",
      "orchestrate",
      "improve",
      "digest",
      "customItem",
      "githubImport",
      "ask",
      "boardReviewer",
      "projectChecklist",
    ] as const
  ).map((shape) => ({ harness: "antigravity" as const, shape, task: "#283" })),
];
