import { z } from "zod";
import { CallerTrust, MachineTrust } from "./devices.ts";
import type { TaskKind, TaskStatus } from "../schemas.ts";

// Cortex's approval gate (docs/features/cortex.md#approval, ADR 0030): which credential a task came from, and the
// owner's recorded yes that it may be started.

/** What can't be told from a credential, and is said by whoever creates the task. It never helps a task: it only asks for care. */
export const CameFrom = z.enum(["email"]);
export type CameFrom = z.infer<typeof CameFrom>;

/**
 * Who made a request, as the server knows it: from the credential that came with it, or from its own work (an
 * automation, an import). Never from an actor's name, which anyone can type.
 *
 * - `owner`: the owner's signed-in browser.
 * - `client`: an agent or app with a credential.
 * - `connector`: the assistant the owner talks to, which passes on a spoken yes.
 * - `runner`: one of the owner's machines, and the agents on it.
 * - `automation`: one of Sail's.
 * - `import`: text read from an issue or a ticket, which others wrote.
 * - `board`: the server itself, for nobody in particular.
 */
export const RequesterKind = z.enum(["owner", "client", "connector", "runner", "automation", "import", "board"]);
export type RequesterKind = z.infer<typeof RequesterKind>;

/** How far the owner trusts the machine a `runner` requester is (ADR 0046), and the credential that trust is on. */
export const RequesterTrust = z.object({
  level: CallerTrust,
  deviceId: z.string().nullable(),
});
export type RequesterTrust = z.infer<typeof RequesterTrust>;

export const Requester = z.object({
  kind: RequesterKind,
  /** The device, machine or automation it was. */
  id: z.string().nullable(),
  name: z.string().nullable(),
  /** A `runner`'s only: read from its credential when the call came in. */
  trust: RequesterTrust.optional(),
});
export type Requester = z.infer<typeof Requester>;

/** Where a task came from: who made it, and what they say it was made from. */
export const TaskOrigin = Requester.extend({ cameFrom: CameFrom.nullable().default(null) });
export type TaskOrigin = z.infer<typeof TaskOrigin>;

/**
 * - `own`: the owner made the task, signed in.
 * - `start`: the owner started a thread on it from the board.
 * - `spoken`: the owner said yes to the connector, which called approve_task.
 * - `before_gate`: the task is older than the gate.
 * - `moved`: the owner brought the board it is on into Cortex, signed in, or moved it here before (ADR 0037).
 * - `trusted`: an agent on a machine the owner trusts made it (ADR 0046); `TaskApproval.trust` says which, and how far.
 * - `sail`: the owner turned Sail on for it, signed in.
 * - `planned`: the owner moved it to Planned, signed in.
 * - `passed_on`: the owner said yes to an agent on a machine they let pass it on, which called approve_task (ADR 0056).
 *   `by` is the machine, `TaskApproval.agent` the agent.
 */
export const ApprovalHow = z.enum([
  "own",
  "start",
  "spoken",
  "before_gate",
  "moved",
  "trusted",
  "sail",
  "planned",
  "passed_on",
]);
export type ApprovalHow = z.infer<typeof ApprovalHow>;

/** The machine whose trust approved a task, its credential then, and the level: lowering it or revoking it cancels. */
export const ApprovalTrust = z.object({
  machineId: z.string(),
  deviceId: z.string().nullable(),
  level: MachineTrust.exclude(["ask"]),
  /** The number of the last lowering of any machine's trust when it approved: later ones withdraw it (ADR 0046). */
  after: z.number().int().optional(),
});
export type ApprovalTrust = z.infer<typeof ApprovalTrust>;

export const TaskApproval = z.object({
  how: ApprovalHow,
  /** The credential it came with; null for a task from before the gate. */
  by: Requester.nullable(),
  at: z.string(),
  /** Set for `trusted` only. */
  trust: ApprovalTrust.nullable().default(null),
  /** For `passed_on` only: the agent, by the name its app gives, which nothing checks. */
  agent: z.string().optional(),
});
export type TaskApproval = z.infer<typeof TaskApproval>;

/** The gate as a card and the task panel show it. */
export const TaskGate = z.object({
  /** Null for a task from before origins were recorded. */
  origin: TaskOrigin.nullable(),
  approval: TaskApproval.nullable(),
  /** Nothing starts the task until the owner approves it. */
  needed: z.boolean(),
  /**
   * Names what a yes would approve, as it is now: `<the text, the plan and the project>.<the machine>`. It goes back
   * with the yes, so one given to a text that has changed since is refused. Null for a task that is approved, and set
   * for one a Trusted machine's trust approved that waits for the owner's go (`awaitsGo`).
   */
  version: z.string().nullable(),
});
export type TaskGate = z.infer<typeof TaskGate>;

/** With a start: the `TaskGate.version` the owner was looking at, which the start approves. */
export const ApprovingVersion = z.string().max(100);

/** How many tasks one approve_task call takes: more than anyone says yes to in one go. */
export const APPROVE_AT_ONCE_MAX = 50;

/**
 * The version a start from an open dialog approves: the text as it was when the dialog opened (`read`), on the machine the
 * dialog shows now, which the owner can pick there. Undefined when nothing was to be approved then, so a task that has
 * come to need it since is refused.
 */
export function approvingFrom(read: string | null | undefined, now: string | null | undefined): string | undefined {
  if (!read) return undefined;
  const machine = now?.split(".")[1];
  return machine === undefined ? read : `${read.split(".")[0]}.${machine}`;
}

/**
 * What the owner's Sail-on or move into Planned sends with it: the version of the task they were looking at, which the
 * change approves. Nothing for a task that has nothing to approve.
 */
export const approvingWith = (task: { gate?: Pick<TaskGate, "version"> | null }): { approving?: string } =>
  task.gate?.version ? { approving: task.gate.version } : {};

/**
 * Whether a task is one that asks for approval: an epic and a manual task are never started, and a finished one is over.
 * It says what to show, not what may start: anyone can finish a task or mark it manual (`isUnapproved`).
 */
export const isGated = (task: {
  kind: TaskKind;
  manual: boolean;
  status: TaskStatus;
  archivedAt: string | null;
}): boolean => task.kind !== "epic" && !task.manual && task.status !== "done" && task.archivedAt === null;

/** A task nothing has started on: until then a change by anyone but the owner takes the approval back. */
export const notStartedYet = (status: TaskStatus): boolean => status === "backlog" || status === "planned";

/**
 * Whether no agent may be started on the task, whatever its status: the owner hasn't approved what it says, or it came
 * from a Trusted machine and the owner hasn't given the go yet (`awaitsGo`). Always false on a board without the gate,
 * and for an epic, which has none.
 */
export const isUnapproved = (task: { gate?: TaskGate | null | undefined }): boolean =>
  task.gate != null && (task.gate.approval === null || task.gate.version !== null);

/**
 * Whether the approval is a Trusted machine's, which counts only once the owner gives the go (ADR 0046): moving the task
 * to Planned or starting it. Until then the task shows as approved, but nothing starts on it, whatever its status.
 */
export const awaitsGo = (approval: Pick<TaskApproval, "how" | "trust"> | null | undefined): boolean =>
  approval?.how === "trusted" && approval.trust?.level === "trusted";

/** Whether the task shows as waiting for the owner's approval. Always false on a board without the gate. */
export const needsApproval = (task: { gate?: TaskGate | null | undefined }): boolean => task.gate?.needed === true;

/**
 * Whether the task waits for the owner's yes to be started: Sail is on for it and it is planned, but nobody who may
 * approve it has, or it changed since. These are the tasks "Start these tasks?" lists (ADR 0053), whoever flagged them;
 * one in Backlog joins once it is planned.
 */
export const waitsToStart = (task: {
  kind: TaskKind;
  manual: boolean;
  status: TaskStatus;
  archivedAt: string | null;
  sail: boolean | null;
  gate?: TaskGate | null | undefined;
}): boolean => task.sail === true && task.status === "planned" && isGated(task) && needsApproval(task);

/**
 * Whether the owner's own yes to the task was passed on, by their connector or by an agent they let: that is the go a
 * Trusted machine's task waits for, so whoever passed it on may move the task to Planned (ADR 0056).
 */
export const yesPassedOn = (approval: Pick<TaskApproval, "how"> | null | undefined): boolean =>
  approval?.how === "spoken" || approval?.how === "passed_on";

/** Who passed on a yes: the agent and its machine, "Claude Code on shuttle". */
export const passedOnBy = (agent: string | null | undefined, machine: string | null | undefined): string =>
  `${agent ?? "an agent"} on ${machine ?? "a machine"}`;

const named = (what: string, name: string | null): string => (name ? `${what} ${name}` : what);

/** Where a task came from, to follow "from". `owner` is how the reader knows the owner: agents are told "the user". */
export function originText(origin: TaskOrigin, owner = "you"): string {
  const who = {
    owner,
    client: origin.name ? `the agent or app ${origin.name}` : "an agent or app",
    connector: origin.name ? `the connector ${origin.name}` : "the connector",
    runner: named("an agent on", origin.name ?? "a machine"),
    automation: origin.name ? `the automation ${origin.name}` : "an automation",
    import: origin.name ? `an import of ${origin.name}` : "an import",
    board: "the board itself",
  }[origin.kind];
  return origin.cameFrom === "email" ? `${who}, from an email` : who;
}

/** How a task was approved, to follow "approved". `owner` as in `originText`. */
export function approvalText(approval: Pick<TaskApproval, "how" | "by" | "trust" | "agent">, owner = "you"): string {
  switch (approval.how) {
    case "own":
      return `when ${owner} created it`;
    case "start":
      return `by ${owner}, starting a thread on the board`;
    case "spoken":
      return `by ${owner}, with a spoken yes to ${approval.by?.name ?? "the connector"}`;
    case "before_gate":
      return "before the approval gate";
    case "moved":
      return `by ${owner}, moving the board here`;
    case "trusted":
      return approval.trust?.level === "full"
        ? `because ${owner} let tasks from ${approval.by?.name ?? "its machine"} start by themselves`
        : `because ${owner} ${owner === "you" ? "trust" : "trusts"} ${approval.by?.name ?? "its machine"}`;
    case "sail":
      return `by ${owner}, turning Sail on`;
    case "planned":
      return `by ${owner}, moving it to Planned`;
    case "passed_on":
      return `with ${owner === "you" ? "your" : `${owner}'s`} yes, passed on by ${passedOnBy(approval.agent, approval.by?.name)}`;
  }
}
