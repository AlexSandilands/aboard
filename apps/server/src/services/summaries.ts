import {
  compareTaskNumbers,
  isGated,
  deriveAttention,
  isBlocked,
  needsMachine,
  listAllowsNone,
  resolveRunOn,
  deriveReviewSummary,
  deriveCurrentStep,
  deriveEpicRollup,
  deriveProgress,
  epicBranchMerge,
  isOfRepository,
  lastMergeInto,
  START_GRANT_MS,
  START_GRANT_SLACK_MS,
  planScreenshots,
  type PlanPhase,
  type PlanStep,
  type TaskGate,
  type TaskHold,
  type TaskMoving,
  type TaskRef,
  type TaskImport,
  type TaskRelation,
  type TaskReview,
  type TaskSummary,
  type IntegrationMerge,
  type TaskLink,
} from "@repo/contracts";
import type { Mark } from "../db/repos/changes.ts";
import type { Repos } from "../db/repos/index.ts";
import type { Pieces } from "../pieces.ts";
import type { StartGrantRecord } from "../db/repos/holds.ts";
import { toLink } from "../db/repos/links.ts";
import type { ImportRecord } from "../db/repos/imports.ts";
import type { MachinePickRecord } from "../db/repos/machinePicks.ts";
import type { FindingRecord, ReviewRecord } from "../db/repos/reviews.ts";
import type { TaskFilter, TaskRecord } from "../db/repos/tasks.ts";
import { isUncovered, versionOf } from "./approvals.ts";
import { loadSettings } from "./settings.ts";
import { integrationBranchOf } from "./targets.ts";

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
    ? {
        status: record.status,
        error: record.error,
        sourceUrl: record.sourceUrl,
        updatedAt: record.updatedAt,
        ...(record.status === "pending" ? { machine: record.machineName, waiting: record.waiting } : {}),
      }
    : null;
}

/** How long after Cortex answered a start grant it may still hold on its machine (ADR 0048). */
const GRANT_LASTS_MS = START_GRANT_MS + START_GRANT_SLACK_MS;

function movingOf(grant: StartGrantRecord | undefined): TaskMoving | null {
  if (!grant) return null;
  return { fromName: grant.machineName, until: new Date(Date.parse(grant.grantedAt) + GRANT_LASTS_MS).toISOString() };
}

export function taskRef(task: TaskRecord | undefined): TaskRef | null {
  return task ? { id: task.id, number: task.number, numberPrefix: task.numberPrefix, title: task.title } : null;
}

/**
 * Whether an integration epic's branch has merged (contracts' epicBranchMerge), from `links`, the epic's own. For a
 * branch that existed already it reads when the epic's work last went in too, off its tasks' pull requests, archived
 * ones included: a merge before that took only some of it.
 */
export function epicMergeOf(repos: Repos, epic: TaskRecord, links: readonly TaskLink[]): IntegrationMerge | null {
  if (epic.kind !== "epic" || !epic.integrationBranchAdopted) return epicBranchMerge(epic, links);
  const ofProject = ofProjectsRepository(repos, epic.projectId);
  return epicBranchMerge(epic, links.filter(ofProject), lastWorkIn(repos, epic, ofProject));
}

/**
 * Whether a link is of the project's own repository, for a branch with an ordinary name (`develop`), which any other
 * repository may have too: with no repository, none is. A branch the board made has the epic's number in its name.
 */
function ofProjectsRepository(repos: Repos, projectId: string): (link: TaskLink) => boolean {
  const repository = repos.projects.get(projectId)?.repository;
  return (link) => !!repository && link.kind === "pr" && link.ref !== null && isOfRepository(link.ref, repository);
}

/** When the last of an epic's work merged into its branch; null for none. */
function lastWorkIn(repos: Repos, epic: TaskRecord, ofProject: (link: TaskLink) => boolean): string | null {
  if (!epic.integrationBranch) return null;
  const children = repos.tasks.childrenOf([epic.id]).map((c) => c.id);
  return lastMergeInto(epic.integrationBranch, repos.links.forTasks(children).map(toLink).filter(ofProject));
}

interface Kept {
  mark: Mark;
  tasks: Map<string, AssembledTask>;
  /** Every task that isn't archived, in lane order. */
  listed: TaskRecord[] | null;
}

/** What was read of the board so far that still stands, per board. */
const kept = new WeakMap<Repos, Kept>();

/** Null inside a write: what it did so far may be rolled back. */
function keptNow(repos: Repos): Kept | null {
  const mark = repos.changes.mark();
  if (mark === null) return null;
  const now = kept.get(repos);
  if (now?.mark.rest !== mark.rest) {
    const fresh: Kept = { mark, tasks: new Map(), listed: null };
    kept.set(repos, fresh);
    return fresh;
  }
  if (now.mark.writes !== mark.writes) {
    forget(repos, now, repos.changes.tasksSince(now.mark.writes));
    now.mark = mark;
  }
  return now;
}

/**
 * Drops what the `written` tasks show, on their own card and on those that name them: their epic's, its tasks', the ones
 * they block or wait for, and the ones closed against them.
 */
function forget(repos: Repos, now: Kept, written: ReadonlySet<string>): void {
  const fresh = new Map(repos.tasks.getMany([...written]).map((t) => [t.id, t]));
  // An epic whose branch existed already goes by its tasks' pull requests too, and a link says only whose it is.
  const epics = new Set([...fresh.values()].flatMap((t) => (t.parentId ? [t.parentId] : [])));
  // As the relations are now; those gone with a write are still in what was kept.
  const related = new Set(repos.relations.neighbours([...written]));
  const isWritten = (id: string | null) => id !== null && written.has(id);
  for (const [id, { record, summary }] of now.tasks) {
    if (
      written.has(id) ||
      epics.has(id) ||
      related.has(id) ||
      isWritten(record.parentId) ||
      isWritten(record.resolvedByTaskId) ||
      summary.blocks.some((t) => written.has(t.id)) ||
      summary.blockedBy.some((t) => written.has(t.id))
    )
      now.tasks.delete(id);
  }
  now.listed = relisted(now.listed, written, fresh);
}

/** The list with the `written` tasks as they are now, or null when one of them came, went or moved in it. */
function relisted(
  listed: readonly TaskRecord[] | null,
  written: ReadonlySet<string>,
  fresh: ReadonlyMap<string, TaskRecord>,
): TaskRecord[] | null {
  if (!listed) return null;
  let found = 0;
  const next = listed.map((was) => {
    const task = written.has(was.id) ? fresh.get(was.id) : was;
    if (task && task !== was) found += 1;
    return task;
  });
  const stays = next.every((task, i): task is TaskRecord => {
    const was = listed[i]!;
    return (
      task !== undefined &&
      task.archivedAt === null &&
      task.projectId === was.projectId &&
      task.status === was.status &&
      task.position === was.position
    );
  });
  const live = [...fresh.values()].filter((t) => t.archivedAt === null).length;
  return stays && found === live ? next : null;
}

/**
 * Summaries (and ordered phases) for many tasks, in the order of `records`. Each is kept until something it shows is
 * written: a pass of Sail asks for a whole project once per automation, and most passes find that little or nothing
 * changed. They are made of the database alone, so what was written to it is all there is to know
 * (db/repos/changes.ts). Shared between callers, so never change one.
 */
export function assembleSummaries(repos: Repos, records: readonly TaskRecord[]): Map<string, AssembledTask> {
  const now = keptNow(repos);
  if (!now) return assemble(repos, records);
  const { tasks } = now;
  const missing = records.filter((r) => !tasks.has(r.id));
  for (const [id, task] of assemble(repos, missing)) tasks.set(id, task);
  return new Map(records.map((r) => [r.id, tasks.get(r.id)!]));
}

/** The tasks that aren't archived, in lane order, kept as their summaries are: don't change them either. */
export function listTasks(repos: Repos, filter: Omit<TaskFilter, "includeArchived"> = {}): TaskRecord[] {
  const now = keptNow(repos);
  if (!now) return repos.tasks.list(filter);
  now.listed ??= repos.tasks.list();
  const lanes = filter.onBoard ? new Set(repos.projects.list(false).map((p) => p.id)) : null;
  return now.listed.filter(
    (t) =>
      (!filter.projectId || t.projectId === filter.projectId) &&
      (!filter.status || t.status === filter.status) &&
      (!filter.flagged || t.sail === true) &&
      (!lanes || lanes.has(t.projectId)),
  );
}

/** Few enough to assemble in a few milliseconds. */
const AT_ONCE = 25;

/**
 * Assembles the board's summaries a few at a time, for whoever asks for all of them next: together they take a large
 * board long enough to hold up the server. One written meanwhile is read again when it is asked for.
 */
export function* readSummaries(repos: Repos): Pieces<void> {
  const records = listTasks(repos);
  for (let i = 0; i < records.length; i += AT_ONCE) {
    yield;
    const there = keptNow(repos)?.tasks;
    const missing = records.slice(i, i + AT_ONCE).flatMap((r) => (there?.has(r.id) ? [] : [r.id]));
    // As it is now: the task may have changed since it was listed, or gone.
    if (missing.length > 0) assembleSummaries(repos, repos.tasks.getMany(missing));
  }
}

/** Builds them with a fixed number of queries. */
function assemble(repos: Repos, records: readonly TaskRecord[]): Map<string, AssembledTask> {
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
  const blockersOf = groupBy(relations, (r) => r.blockedId);
  const blockedByIt = groupBy(relations, (r) => r.blockerId);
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
  // Each task's latest grant to a machine it left (fleet.md#the-start-lease): the web hides it once it has run out.
  const moving = repos.holds.movingFor(ids);
  const machines = new Map(holds.size > 0 ? repos.fleet.all().map((m) => [m.id, m]) : []);
  // A cloud board's Any machine picks and the epics' own Run on, read once for every task (ADR 0039).
  const picks = repos.inCloud ? repos.machinePicks.forTasks(ids) : new Map<string, MachinePickRecord>();
  const parentIds = repos.inCloud ? [...new Set(records.flatMap((r) => (r.parentId ? [r.parentId] : [])))] : [];
  const epicRunOns = new Map(repos.tasks.getMany(parentIds).map((e) => [e.id, e.runOn]));
  const holdOf = (taskId: string): TaskHold | null => {
    const hold = holds.get(taskId);
    if (!hold) return null;
    return {
      machineId: hold.machineId,
      machineName: machines.get(hold.machineId)?.name ?? "a machine",
      since: hold.heldAt,
      disconnectedAt: machines.get(hold.machineId)?.disconnectedAt ?? null,
    };
  };

  // A cloud server's task that Sail may start, with no machine to start it on (fleet.md#choosing-a-machine-on-cortex).
  const flagged = repos.inCloud ? records.filter((r) => r.sail === true && r.approval && needsMachine(r, null)) : [];
  const known = new Set(flagged.length > 0 ? repos.fleet.all().map((m) => m.id) : []);
  // With one machine the choice is plain, and the card says to make it: Needs attention is for a real choice (or none).
  const choiceToMake = known.size !== 1;
  const projects = new Map([...new Set(flagged.map((r) => r.projectId))].map((id) => [id, repos.projects.get(id)]));
  const noMachineSince = new Map(
    flagged.flatMap((r) => {
      const project = projects.get(r.projectId);
      // Without a repository Sail doesn't start it anywhere, so a machine wouldn't help.
      if (!project?.repository || holds.has(r.id)) return [];
      const epicRunOn = r.parentId ? (epicRunOns.get(r.parentId) ?? null) : null;
      const { machineId, any, list } = resolveRunOn(r.runOn, project.runOn, (id) => known.has(id), epicRunOn);
      // A list that allows none of the board's machines waits for the user however many there are.
      const none = list ? listAllowsNone(list, known) : choiceToMake && machineId === null && !any;
      return none ? [[r.id, r.statusChangedAt] as const] : [];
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
            },
          }
        : {}),
    };
  };

  // Each task's project default, so that a summary alone says where its work goes (taskTarget).
  const projectTargets = new Map(
    [...new Set(records.map((r) => r.projectId))].map((id) => [id, repos.projects.get(id)?.targetBranch ?? null]),
  );

  const gated = repos.gated();
  const gateOf = (record: TaskRecord, phases: readonly PlanPhase[]): TaskGate | undefined => {
    if (!gated || record.kind === "epic") return undefined;
    const { approval } = record;
    return {
      origin: record.origin,
      approval: approval
        ? {
            how: approval.how,
            by: approval.by,
            at: approval.at,
            trust: approval.trust,
            ...(approval.agent ? { agent: approval.agent } : {}),
          }
        : null,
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
    const blockedBy = relatedTasks((blockersOf.get(record.id) ?? []).map((r) => r.blockerId));
    const hold = holdOf(record.id);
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
      dismissals: dismissalsByTask.get(record.id) ?? [],
    });
    const summary: TaskSummary = {
      id: record.id,
      number: record.number,
      numberPrefix: record.numberPrefix,
      hold,
      moving: movingOf(moving.get(record.id)),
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
      blocks: relatedTasks((blockedByIt.get(record.id) ?? []).map((r) => r.blockedId)),
      blocked: isBlocked(blockedBy),
      resolution: record.resolution,
      resolvedBy: taskRef(record.resolvedByTaskId ? referenced.get(record.resolvedByTaskId) : undefined),
      progress: deriveProgress(phases),
      stepStatuses: phases.flatMap((p) => p.steps.map((s) => s.status)),
      currentStep: deriveCurrentStep(phases),
      screenshots: planScreenshots(phases).length,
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
      mockupFirst: record.mockupFirst,
      ...(record.signOffs.length ? { signOffs: record.signOffs } : {}),
      priority: record.priority,
      manual: record.manual,
      dueDate: record.dueDate,
      delivery: record.kind === "epic" ? record.delivery : null,
      ...integrationBranchOf(record, record.parentId ? referenced.get(record.parentId) : undefined),
      targetBranch: record.targetBranch,
      projectTargetBranch: projectTargets.get(record.projectId) ?? null,
      workingBranch: record.workingBranch,
      integrationMerge: epicMergeOf(repos, record, links),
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
