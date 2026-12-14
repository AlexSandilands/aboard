import {
  ESCALATION_REASON_TEXT,
  SAIL_ACTOR,
  SAIL_REVIEW_PRS,
  type RepoPrHandoff,
  type RepoPrReviewed,
  type RepoPrReviewState,
  type TaskSummary,
} from "@repo/contracts";
import type { AttentionService } from "./attention.ts";
import type { Core } from "./core.ts";
import type { NotificationsService } from "./notifications.ts";
import type { TasksService } from "./types.ts";

/**
 * What Review PRs last did on other people's PRs (docs/features/sail.md#other-peoples-prs): the hand-off comment
 * to edit, the manual task, and the clean PRs waiting for the user's approval, which Needs you lists. A machine that
 * reviews them for a cloud server keeps its own, for its next read, and tells the server each change in its log: the
 * manual tasks are made there (docs/features/cortex.md#other-peoples-pull-requests).
 */
export interface RepoPrReviewsService {
  get(host: string, repo: string, number: number): RepoPrReviewState | null;
  inRepo(host: string, repo: string): RepoPrReviewState[];
  /** Clean PRs waiting for the user's approval, oldest first. */
  ready(): RepoPrReviewState[];
  /** Saves a review's outcome, with what it does to the PR's manual task. Answers with that task, where it is. */
  reviewed(reviewed: RepoPrReviewed): { taskId: string | null };
  /** Changes what a waiting PR waits for. */
  rewait(state: RepoPrReviewState, reasonDetail: string): void;
  /** Lifts the PR off Needs you (and marks its notice read); false when it wasn't on it. */
  clearReady(host: string, repo: string, number: number): boolean;
  /**
   * On a cloud server: what the machine that reviews the project's other people's PRs did. Another machine's word is
   * dropped: what it knows is older than what the one that has them since has said.
   */
  keepFromMachine(reviewed: RepoPrReviewed, machineId: string): void;
}

/** The notification's dedupe key prefix for a PR ready for approval, so lifting it marks the notice read. */
export const readyNoticeKey = (host: string, repo: string, number: number): string =>
  `pr-ready:${host}/${repo}#${number}:`;

const isOpenTask = (t: TaskSummary) => t.archivedAt === null && t.status !== "done";

export function createRepoPrReviewsService(
  core: Core,
  deps: {
    notifications: NotificationsService;
    attention: AttentionService;
    tasks: () => TasksService;
    /** Set on a runner: tells its board, which has the manual tasks. */
    report?: (reviewed: RepoPrReviewed) => void;
  },
): RepoPrReviewsService {
  const { repos } = core;

  /** The open manual task for the PR: the one remembered, else one linking it, else one titled after it. */
  const findTask = (pr: RepoPrReviewed["state"], taskId: string | null): TaskSummary | null => {
    if (taskId) {
      try {
        const task = deps.tasks().summary(taskId);
        if (isOpenTask(task)) return task;
      } catch {
        // Deleted since.
      }
    }
    const tasks = deps.tasks().summaries({ projectId: pr.projectId }).filter(isOpenTask);
    return (
      tasks.find((t) =>
        t.links.some(
          (l) =>
            l.kind === "pr" &&
            ((l.ref && l.ref.host === pr.host && l.ref.repo.toLowerCase() === pr.repo && l.ref.number === pr.number) ||
              l.url === pr.url),
        ),
      ) ??
      tasks.find((t) => t.title.startsWith(`Review PR #${pr.number}:`)) ??
      null
    );
  };

  /** Closes the PR's hand-off task: Sail approved it after all, or the user resumed it. */
  const closeTask = (pr: RepoPrReviewed["state"], taskId: string | null, note: string): void => {
    const task = findTask(pr, taskId);
    if (!task) return;
    deps.tasks().addNote(task.id, note, SAIL_ACTOR);
    if (task.attentionRequest) deps.attention.clear(task.id, SAIL_ACTOR);
    deps.tasks().move(task.id, { status: "done" }, SAIL_ACTOR);
  };

  /** Finds or makes the manual task for a real escalation; asks for attention only when it is new or the reason changed. */
  const handOff = (pr: RepoPrReviewed["state"], before: RepoPrReviewState | null, handoff: RepoPrHandoff): string => {
    const reason = pr.reason ?? "review_gate";
    const asks = `PR #${pr.number}: ${handoff.why}`;
    const text = [
      `**Why:** ${ESCALATION_REASON_TEXT[reason]}: ${handoff.why}`,
      "",
      `**What it does:** ${handoff.summary.trim()}`,
      "",
      "**To look at:**",
      ...(handoff.checklist.length > 0 ? handoff.checklist.map((c) => `- [ ] ${c}`) : ["- [ ] The PR as a whole"]),
      "",
      `[Sail's comment](${handoff.commentUrl}) · [the PR](${pr.url}). Reply on the PR with \`/sail resume\` to hand it back to Sail, or \`/sail stop\` to keep it off this PR.`,
    ].join("\n");
    const existing = findTask(pr, before?.taskId ?? null);
    if (existing) {
      deps.tasks().addNote(existing.id, `Sail handed PR #${pr.number} over again.\n\n${text}`, SAIL_ACTOR);
      if (before?.reason !== reason) deps.attention.request(existing.id, asks, SAIL_ACTOR);
      return existing.id;
    }
    const created = deps.tasks().create({
      projectId: pr.projectId,
      title: `Review PR #${pr.number}: ${pr.title}`.slice(0, 200),
      description: text,
      manual: true,
      labels: ["review"],
      links: [{ value: pr.url }],
      actor: SAIL_ACTOR,
    });
    deps.attention.request(created.id, asks, SAIL_ACTOR);
    return created.id;
  };

  /** Saves the review here, with its manual task. */
  const keep = ({ state, closes, handoff }: RepoPrReviewed, machineId: string | null): string | null =>
    core.write((fx) => {
      const before = repos.repoPrReviews.get(state.host, state.repo, state.number);
      let taskId = before?.taskId ?? null;
      if (closes !== null) {
        closeTask(state, taskId, closes);
        taskId = null;
      }
      if (handoff) taskId = handOff(state, before, handoff);
      repos.repoPrReviews.upsert({ ...state, taskId }, machineId);
      fx.sail();
      return taskId;
    });

  /** Saves what a machine did here, and tells its board. */
  const keepAndReport = (reviewed: RepoPrReviewed): void =>
    core.write((fx) => {
      repos.repoPrReviews.upsert({ ...reviewed.state, taskId: null });
      deps.report!(reviewed);
      fx.sail();
    });

  const save = (reviewed: RepoPrReviewed): string | null => {
    if (!deps.report) return keep(reviewed, null);
    keepAndReport(reviewed);
    return null;
  };

  return {
    get: (host, repo, number) => repos.repoPrReviews.get(host, repo, number),
    inRepo: (host, repo) => repos.repoPrReviews.inRepo(host, repo),
    ready: () => repos.repoPrReviews.ready(),
    reviewed: (reviewed) => ({ taskId: save(reviewed) }),
    rewait({ taskId: _taskId, ...state }, reasonDetail) {
      save({ state: { ...state, reasonDetail, updatedAt: core.now().toISOString() }, closes: null, handoff: null });
    },
    clearReady(host, repo, number) {
      return core.write((fx) => {
        const cleared = repos.repoPrReviews.clearReady(host, repo, number, core.now().toISOString());
        if (cleared) {
          deps.notifications.resolve({ keyPrefix: readyNoticeKey(host, repo, number) });
          const { taskId: _taskId, ...state } = repos.repoPrReviews.get(host, repo, number)!;
          deps.report?.({ state, closes: null, handoff: null });
          fx.sail();
        }
        return cleared;
      });
    },
    keepFromMachine(reviewed, machineId) {
      const { projectId } = reviewed.state;
      // A project deleted here since has no owner either. A machine lets go only once its log is read (workPlaces.release).
      if (repos.sailWork.owner(SAIL_REVIEW_PRS, projectId) === machineId) keep(reviewed, machineId);
    },
  };
}
