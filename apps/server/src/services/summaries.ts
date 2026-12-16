import {
  compareTaskNumbers,
  isGated,
  deriveAttention,
  isBlocked,
  needsMachine,
  resolveRunOn,
  deriveReviewSummary,
  deriveCurrentStep,
  deriveEpicRollup,
  deriveProgress,
  epicBranchMerge,
  type PlanPhase,
  type PlanStep,
  taskLabel,
  type HeldIntent,
  type TaskGate,
  type TaskHold,
  type TaskLettingGo,
  type WaitingOnHeld,
  type TaskRef,
  type TaskImport,
  type TaskRelation,
  type TaskReview,
  type TaskSummary,
} from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";
import { toLink } from "../db/repos/links.ts";
import type { ImportRecord } from "../db/repos/imports.ts";
import type { MachinePickRecord } from "../db/repos/machinePicks.ts";
import type { FindingRecord, ReviewRecord } from "../db/repos/reviews.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { isUncovered, versionOf } from "./approvals.ts";
import { heldIntentOf } from "./heldIntents.ts";
import { loadSettings } from "./settings.ts";

/** Held edits whose first argument is the step they change. */
const STEP_EDITS: ReadonlySet<string> = new Set(["plans.updateStep", "plans.moveStep"]);

export interface AssembledTask {
  record: TaskRecord;
  summary: TaskSummary;
  phases: PlanPhase[];
  /** Review rounds, oldest first, with their findings. */
  reviews: TaskReview[];
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

/** Joins rounds with their findings in contract shape. */
export function toTaskReviews(rounds: readonly ReviewRecord[], findings: readonly FindingRecord[]): TaskReview[] {
  const byReview = groupBy(findings, (f) => f.reviewId);
  return rounds.map((round) => ({
    ...round,
    findings: (byReview.get(round.id) ?? []).map(({ taskId: _t, round: n, position, ...f }) => ({
      ...f,
      label: `R${n}.${position}`,
    })),
  }));
}

export function toTaskImport(record: ImportRecord | undefined): TaskImport | null {
  return record
    ? { status: record.status, error: record.error, sourceUrl: record.sourceUrl, updatedAt: record.updatedAt }
    : null;
}

export function taskRef(task: TaskRecord | undefined): TaskRef | null {
  return task ? { id: task.id, number: task.number, numberPrefix: task.numberPrefix, title: task.title } : null;
}

/** An integration epic's branch, for the epic itself and for its tasks; null otherwise. */
function integrationBranchOf(record: TaskRecord, parent: TaskRecord | undefined): string | null {
  const epic = record.kind === "epic" ? record : parent;
  return epic?.delivery === "integration" ? epic.integrationBranch : null;
}

/**
 * Builds summaries (and ordered phases) for many tasks with a fixed number of queries.
 * The returned map preserves the order of `records`.
 */
export function assembleSummaries(repos: Repos, records: readonly TaskRecord[]): Map<string, AssembledTask> {
  const ids = records.map((r) => r.id);
  const result = new Map<string, AssembledTask>();
  if (ids.length === 0) return result;

  const phasesByTask = groupBy(repos.plans.phasesFor(ids), (p) => p.taskId);
  const stepsByPhase = groupBy(repos.plans.stepsFor(ids), (s) => s.phaseId);
  const linksByTask = groupBy(repos.links.forTasks(ids).map(toLink), (l) => l.taskId);
  const notes = new Map(repos.logbook.lastNotes(ids).map((e) => [e.taskId, e]));
  const refIds = [
    ...new Set(records.flatMap((r) => [r.resolvedByTaskId, r.parentId].filter((id): id is string => id !== null))),
  ];
  const referenced = new Map(repos.tasks.getMany(refIds).map((t) => [t.id, t]));
  const epicIds = records.filter((r) => r.kind === "epic").map((r) => r.id);
  const childrenByEpic = groupBy(
    repos.tasks.childrenOf(epicIds).filter((c) => c.archivedAt === null),
    (c) => c.parentId!,
  );
  const roundsByTask = groupBy(repos.reviews.forTasks(ids), (r) => r.taskId);
  const findingsByTask = groupBy(repos.reviews.findingsFor(ids), (f) => f.taskId);
  const labelsByTask = repos.labels.forTasks(ids);
  const relations = repos.relations.forTasks(ids);
  const related = new Map(
    repos.tasks.getMany([...new Set(relations.flatMap((r) => [r.blockerId, r.blockedId]))]).map((t) => [t.id, t]),
  );
  const toRelation = (id: string): TaskRelation | null => {
    const task = related.get(id);
    return task
      ? {
          id: task.id,
          number: task.number,
          numberPrefix: task.numberPrefix,
          title: task.title,
          status: task.status,
          archived: task.archivedAt !== null,
        }
      : null;
  };
  const relatedTasks = (relatedIds: string[]): TaskRelation[] =>
    relatedIds
      .map((id) => toRelation(id))
      .filter((t): t is TaskRelation => t !== null)
      .sort(compareTaskNumbers);
  const importsByTask = repos.imports.forTasks(ids);
  const sailByTask = repos.sailRuns.attentionFor(ids);
  const dismissalsByTask = repos.attentionDismissals.forTasks(ids);
  const cleanPrReviewByTask = repos.sailRuns.cleanPrReviewTimes(ids);
  const { reviewMaxRounds } = loadSettings(repos);
  const holds = repos.holds.forTasks(ids);
  const waiting = holds.size > 0 ? repos.holds.waitingFor([...holds.keys()]) : new Map<string, number>();
  const machines = new Map(holds.size > 0 ? repos.fleet.all().map((m) => [m.id, m]) : []);
  // A cloud board's Any machine picks and the epics' own Run on, read once for every task (ADR 0039).
  const picks = repos.inCloud ? repos.machinePicks.forTasks(ids) : new Map<string, MachinePickRecord>();
  const parentIds = repos.inCloud ? [...new Set(records.flatMap((r) => (r.parentId ? [r.parentId] : [])))] : [];
  const epicRunOns = new Map(repos.tasks.getMany(parentIds).map((e) => [e.id, e.runOn]));
  // Machines a task was taken back from while away, until they let go of their copy (fleet.md#taking-a-task-back).
  // Cortex's machines keep none: its lost rows only say who is still to be told to stop and push (ADR 0042).
  const lost = repos.inCloud ? new Map<string, never[]>() : repos.holds.lostForTasks(ids);
  const fleet = new Map(lost.size > 0 ? repos.fleet.all().map((m) => [m.id, m]) : []);
  const lettingGoOf = (taskId: string): TaskLettingGo[] =>
    (lost.get(taskId) ?? []).flatMap((l) => {
      // One that lost a task on Any machine before its go-ahead started nothing on it (ADR 0039).
      const machine = picks.get(taskId)?.dropped.includes(l.machineId) ? undefined : fleet.get(l.machineId);
      return machine ? [{ machineId: machine.id, machineName: machine.name, since: l.lostAt }] : [];
    });
  // An epic's archive, delete or move waiting for held tasks of it, grouped by what was asked together.
  const waitingOn = new Map<string, WaitingOnHeld[]>();
  const onTargets = repos.holds.intentsOn(ids).filter((row) => row.taskId !== row.targetId);
  const groups = new Map<string, typeof onTargets>();
  for (const row of onTargets) groups.set(row.groupId, [...(groups.get(row.groupId) ?? []), row]);
  for (const rows of groups.values()) {
    const first = rows[0]!;
    const heldHere = repos.holds.forTasks(rows.map((r) => r.taskId));
    const entry: WaitingOnHeld = {
      action: first.action,
      ...(first.args.projectId ? { projectId: first.args.projectId } : {}),
      tasks: repos.tasks.getMany(rows.map((r) => r.taskId)).map((t) => taskLabel(t)),
      machines: [...new Set([...heldHere.values()].map((h) => repos.fleet.get(h.machineId)?.name ?? "a machine"))],
    };
    waitingOn.set(first.targetId, [...(waitingOn.get(first.targetId) ?? []), entry]);
  }
  const intents = new Map<string, HeldIntent[]>();
  for (const row of holds.size > 0 ? repos.holds.intentsFor([...holds.keys()]) : []) {
    intents.set(row.taskId, [...(intents.get(row.taskId) ?? []), heldIntentOf(row)]);
  }

  const holdOf = (taskId: string): TaskHold | null => {
    const hold = holds.get(taskId);
    if (!hold) return null;
    const count = waiting.get(taskId) ?? 0;
    // What the waiting edits touched, so the panel can mark them; the steps an edit names come first in its arguments.
    const open = count > 0 ? repos.holds.editsForTask(taskId).filter((edit) => edit.settledHead === null) : [];
    const steps = open.flatMap((edit) =>
      STEP_EDITS.has(edit.op) && typeof edit.args[0] === "string" ? [edit.args[0]] : [],
    );
    return {
      machineId: hold.machineId,
      machineName: machines.get(hold.machineId)?.name ?? "a machine",
      since: hold.heldAt,
      disconnectedAt: machines.get(hold.machineId)?.disconnectedAt ?? null,
      waiting: count,
      waitingSteps: [...new Set(steps)],
      waitingEvents: open.flatMap((edit) => edit.eventIds),
      intents: intents.get(taskId) ?? [],
    };
  };

  // A cloud server's task that Sail may start, with no machine to start it on (fleet.md#choosing-a-machine-on-cortex).
  const flagged = repos.inCloud ? records.filter((r) => r.sail === true && r.approval && needsMachine(r, null)) : [];
  const known = new Set(flagged.length > 0 ? repos.fleet.all().map((m) => m.id) : []);
  const projects = new Map([...new Set(flagged.map((r) => r.projectId))].map((id) => [id, repos.projects.get(id)]));
  const noMachineSince = new Map(
    flagged.flatMap((r) => {
      const project = projects.get(r.projectId);
      // Without a repository Sail doesn't start it anywhere, so a machine wouldn't help.
      if (!project?.repository || holds.has(r.id)) return [];
      const epicRunOn = r.parentId ? (epicRunOns.get(r.parentId) ?? null) : null;
      const { machineId, any } = resolveRunOn(r.runOn, project.runOn, (id) => known.has(id), epicRunOn);
      return machineId === null && !any ? [[r.id, r.statusChangedAt] as const] : [];
    }),
  );

  const named = new Map(picks.size > 0 ? repos.fleet.all().map((m) => [m.id, m]) : []);
  /** A cloud board's: the epic's choice the task follows, and the machine picked for it on Any machine (ADR 0039). */
  const cloudPlace = (record: TaskRecord): Pick<TaskSummary, "epicRunOn" | "machinePick"> => {
    const epicRunOn = record.parentId ? epicRunOns.get(record.parentId) : undefined;
    const pick = record.kind === "epic" ? null : (picks.get(record.id) ?? null);
    const nameOf = (id: string) => named.get(id)?.name ?? "a machine that was removed";
    return {
      ...(epicRunOn !== undefined ? { epicRunOn } : {}),
      ...(pick
        ? {
            machinePick: {
              machineId: pick.machineId,
              machineName: pick.machineId ? nameOf(pick.machineId) : pick.machineName,
              reason: pick.reason,
              at: pick.pickedAt,
              goAheadAt: pick.goAheadAt,
              lost: pick.dropped.map(nameOf),
            },
          }
        : {}),
    };
  };

  const gated = repos.gated();
  const gateOf = (record: TaskRecord, phases: readonly PlanPhase[]): TaskGate | undefined => {
    if (!gated || record.kind === "epic") return undefined;
    // On a machine, a task it only refers to: whether that one is approved is the board's to say.
    if (!repos.inCloud && repos.workingCopies.get(record.id)?.role === "reference") return undefined;
    const { approval } = record;
    return {
      origin: record.origin,
      approval: approval ? { how: approval.how, by: approval.by, at: approval.at } : null,
      needed: isUncovered(record) && isGated(record),
      version: versionOf(repos, record, phases),
    };
  };

  for (const record of records) {
    const phases: PlanPhase[] = (phasesByTask.get(record.id) ?? []).map((phase) => ({
      id: phase.id,
      title: phase.title,
      position: phase.position,
      steps: (stepsByPhase.get(phase.id) ?? []).map(({ taskId: _taskId, ...step }): PlanStep => step),
    }));
    const gate = gateOf(record, phases);
    const links = linksByTask.get(record.id) ?? [];
    const note = notes.get(record.id);
    const rounds = roundsByTask.get(record.id) ?? [];
    const findings = findingsByTask.get(record.id) ?? [];
    const review = deriveReviewSummary(rounds, findings, reviewMaxRounds, cleanPrReviewByTask.get(record.id) ?? null);
    const issueImport = toTaskImport(importsByTask.get(record.id));
    const blockedBy = relatedTasks(relations.filter((r) => r.blockedId === record.id).map((r) => r.blockerId));
    const hold = holdOf(record.id);
    const lettingGo = lettingGoOf(record.id);
    const attention = deriveAttention({
      phases,
      links,
      status: record.status,
      // A finished or manual task's review is history: the badge stays, the call to action doesn't.
      review: record.status === "done" || record.manual ? null : review,
      issueImport,
      sail: sailByTask.get(record.id) ?? null,
      request: record.attentionRequest,
      disconnected: hold?.disconnectedAt
        ? { machineId: hold.machineId, machineName: hold.machineName, since: hold.disconnectedAt }
        : null,
      noMachineSince: noMachineSince.get(record.id) ?? null,
      lettingGo,
      dismissals: dismissalsByTask.get(record.id) ?? [],
    });
    const summary: TaskSummary = {
      id: record.id,
      number: record.number,
      numberPrefix: record.numberPrefix,
      hold,
      ...(waitingOn.has(record.id) ? { waitingOnHeld: waitingOn.get(record.id) } : {}),
      ...(lettingGo.length > 0 ? { lettingGo } : {}),
      runOn: record.runOn,
      ...(repos.inCloud ? cloudPlace(record) : {}),
      ranOn: record.ranOn
        ? { machineId: record.ranOn.machineId, machineName: record.ranOn.name, prefix: record.ranOn.prefix }
        : null,
      projectId: record.projectId,
      kind: record.kind,
      parent: taskRef(record.parentId ? referenced.get(record.parentId) : undefined),
      rollup: record.kind === "epic" ? deriveEpicRollup(childrenByEpic.get(record.id) ?? []) : null,
      title: record.title,
      status: record.status,
      position: record.position,
      archivedAt: record.archivedAt,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      statusChangedAt: record.statusChangedAt,
      labels: labelsByTask.get(record.id) ?? [],
      blockedBy,
      blocks: relatedTasks(relations.filter((r) => r.blockerId === record.id).map((r) => r.blockedId)),
      blocked: isBlocked(blockedBy),
      resolution: record.resolution,
      resolvedBy: taskRef(record.resolvedByTaskId ? referenced.get(record.resolvedByTaskId) : undefined),
      progress: deriveProgress(phases),
      stepStatuses: phases.flatMap((p) => p.steps.map((s) => s.status)),
      currentStep: deriveCurrentStep(phases),
      links,
      attention: attention.attention,
      dismissedAttention: attention.dismissed,
      attentionRequest: record.attentionRequest,
      lastNote: note
        ? { text: typeof note.payload.text === "string" ? note.payload.text : "", actor: note.actor, at: note.at }
        : null,
      autoReview: record.autoReview,
      reviewModel: record.reviewModel,
      prReviewers: record.prReviewers,
      operationModels: record.operationModels,
      sail: record.sail,
      autoMerge: record.autoMerge,
      priority: record.priority,
      manual: record.manual,
      dueDate: record.dueDate,
      delivery: record.kind === "epic" ? record.delivery : null,
      integrationBranch: integrationBranchOf(record, record.parentId ? referenced.get(record.parentId) : undefined),
      workingBranch: record.workingBranch,
      integrationMerge: epicBranchMerge(record, links),
      review,
      suggestedModel: record.suggestedModel,
      import: issueImport,
      movedTo: record.movedTo,
      movedFrom: record.movedFrom,
      ...(gate ? { gate } : {}),
    };
    result.set(record.id, { record, summary, phases, reviews: toTaskReviews(rounds, findings) });
  }
  return result;
}
