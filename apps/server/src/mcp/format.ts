import {
  OFFERED_HARNESSES,
  INHERIT,
  type ModelChoice,
  TASK_OPERATION_LABELS,
  type TaskOperationChoice,
  type TaskOperationId,
  readsSessionStatus,
  storedTaskNumber,
  taskLabel,
  movedFromLine,
  workingBranchLine,
  AGENT_HARNESSES,
  cacheReadShare,
  totalTokens,
  SELF_LINK_FAILED,
  SELF_LINK_T3_REFUSED,
  selfLinkCall,
  requestText,
  besidesSignOff,
  signOffAsksByPr,
  type SignOffAsk,
  selfLinkUnless,
  selfLinkLookups,
  selfLinkReminder,
  type AgentHarness,
  CAPTURE_WORDS,
  isUiTask,
  planScreenshots,
  TASK_STATUSES,
  checksWaitText,
  shownChecksWait,
  sailRunEventText,
  awaitingBranchMerge,
  describeEpicRollup,
  describeRunModel,
  findTicketKeys,
  formatBytes,
  formatPlanText,
  isGatingSeverity,
  type LabelUsage,
  type ModelSettings,
  reviewBadgeLabel,
  reviewFixedAtLimit,
  resolveTaskModel,
  reviewIsDone,
  reviewIsInProgress,
  type ReviewFinding,
  type PlanPhase,
  type PrSnapshot,
  type Project,
  type NotMerging,
  type NotStarting,
  type TaskDetail,
  type LogbookEntry,
  type TaskLink,
  type TaskRelation,
  type TaskStatus,
  type TargetFields,
  type TaskSummary,
  ticketHref,
  ticketLabel,
  type TicketSystem,
  unansweredThreads,
  approvalBlock,
  ApprovalHow,
  approvalText,
  awaitsGo,
  passedOnBy,
  isGated,
  mergesUnasked,
  needsApproval,
  notStartedYet,
  originText,
  taskTarget,
  waitsToStart,
  checkChoice,
  type CheckChoice,
  hasCheckChoice,
  hasPickStep,
  isCheckChosen,
  MOCKUP_FIRST_WORK,
  MOCKUP_LABEL,
  PICK_STEP,
  pickIsMade,
} from "@repo/contracts";

/** A model choice as an agent writes it back: a tier, a custom model's id, or provider:model. */
const modelChoiceText = (choice: ModelChoice): string =>
  choice === INHERIT
    ? "inherit"
    : "tier" in choice
      ? choice.tier
      : "profile" in choice
        ? choice.profile
        : `${choice.provider}:${choice.model}`;
import { currentRequester } from "../services/requester.ts";
import { redact } from "../integrations/agents/claudeTranscript.ts";
import type { SessionTranscript } from "../integrations/agents/sessionTranscript.ts";

/** Plaintext renderings for agents. Compact, stable, no JSON dumps. */

/** Who is starting work (null for a client the board can't place), and the name its session should go by. */
export interface SelfLinkAsk {
  harness: AgentHarness | null;
  label: string;
}

/**
 * The harness an MCP client is, when it can link its own session: Claude Code says `claude-code`; Copilot CLI's name
 * has `copilot` in it, which VS Code's ("Visual Studio Code") doesn't; Codex says `codex-mcp-client` (codex-cli 0.166.0);
 * Antigravity's agy says `antigravity-client` (agy 1.5.19), in T3 Code too. Null for a harness the board doesn't offer
 * (the Copilot CLI, ADR 0022): it is answered like an unknown client, since the self-link texts name only offered ones.
 */
export function harnessOfClient(client: string | undefined): AgentHarness | null {
  const harness = clientHarness(client);
  return harness && OFFERED_HARNESSES.includes(harness) ? harness : null;
}

function clientHarness(client: string | undefined): AgentHarness | null {
  if (!client) return null;
  if (/claude[-_ ]?code/i.test(client)) return "claude-code";
  if (/copilot/i.test(client)) return "copilot-cli";
  if (/^codex[-_ ]mcp[-_ ]client$/i.test(client)) return "codex";
  if (/^antigravity[-_ ]client$/i.test(client)) return "antigravity";
  return null;
}

export function statusLabel(status: TaskStatus): string {
  return TASK_STATUSES.find((s) => s.value === status)?.label ?? status;
}

/** "done by #4", "duplicate of #4", "won't do"; null for open tasks. */
export function resolutionText(task: Pick<TaskSummary, "resolution" | "resolvedBy">): string | null {
  const by = task.resolvedBy ? ` ${taskLabel(task.resolvedBy)}` : "";
  switch (task.resolution) {
    case "completed":
      return `done by${by || " another task"}`;
    case "duplicate":
      return `duplicate of${by || " another task"}`;
    case "wont_do":
      return "won't do";
    case null:
      return null;
  }
}

export function projectLabel(project: Project | undefined): string {
  if (!project) return "unknown project";
  const where = [project.workspaceRoot, project.repository].filter(Boolean).join(", ");
  return where ? `${project.title} (${where})` : project.title;
}

/** Checks that aren't required to merge, shown beside the verdict: "checks passing (1 optional pending)". */
function optionalChecksText(optional: PrSnapshot["optionalChecks"]): string {
  if (!optional) return "";
  const parts = [
    optional.pending > 0 ? `${optional.pending} optional pending` : "",
    optional.failing > 0 ? `${optional.failing} optional failing` : "",
  ].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

/** "@bob", or "a deleted account" for GitHub's ghost. */
const loginText = (login: string | null): string => (login ? `@${login}` : "a deleted account");

/**
 * The PR's unanswered review threads and who spoke last on them: ", 3 unanswered review threads (@coderabbitai, @bob;
 * no repo access: @stranger)". An orchestrator reads PRs with `gh pr view`, which doesn't show inline threads. Threads
 * read before the author was kept name nobody.
 */
function unansweredText(snapshot: PrSnapshot, trustedBots: readonly string[]): string {
  const threads = unansweredThreads(snapshot, trustedBots);
  if (threads.length === 0) return "";
  const named = threads.filter((t) => t.author !== null);
  const trusted = [...new Set(named.filter((t) => t.trusted).map((t) => loginText(t.author)))];
  const untrusted = [...new Set(named.filter((t) => !t.trusted).map((t) => loginText(t.author)))];
  const who = [trusted.join(", "), untrusted.length > 0 ? `no repo access: ${untrusted.join(", ")}` : ""]
    .filter(Boolean)
    .join("; ");
  const count = `${threads.length} unanswered review thread${threads.length === 1 ? "" : "s"}`;
  return `, ${count}${who ? ` (${who})` : ""}`;
}

/**
 * On a PR that needs an approval, the unresolved threads the user's account answered last (Sail fixed or declined
 * the point): ", 1 answered review thread waiting on the reviewer". A reviewer bot may hold its approval until it
 * resolves them, so they explain a PR that waits with nothing unanswered.
 */
function answeredText(snapshot: PrSnapshot): string {
  const answered = approvalBlock(snapshot)?.answered ?? 0;
  return answered > 0 ? `, ${answered} answered review thread${answered === 1 ? "" : "s"} waiting on the reviewer` : "";
}

/**
 * One link, for agents. `ticketSystems` names a ticket's system ("<System> KEY"); without them it shows its id.
 * `trustedBots` (Fix PRs' list, parsed) counts those review bots as having repository access. `checksWait` is when a
 * PR without checks starts counting as passing (`shownChecksWait`), while that is still to come.
 */
export function linkText(
  link: TaskLink,
  ticketSystems: readonly TicketSystem[] = [],
  trustedBots: readonly string[] = [],
  checksWait: number | null = null,
): string {
  const label = link.label ? ` "${link.label}"` : "";
  switch (link.kind) {
    case "pr": {
      const name = link.ref ? `${link.ref.repo}#${link.ref.number}` : "PR";
      const s = link.snapshot;
      const state = s
        ? ` (${s.state}, ${checksWait === null ? `checks ${s.checks}` : checksWaitText(checksWait).toLowerCase()}${optionalChecksText(s.optionalChecks)}${s.reviewDecision ? `, ${s.reviewDecision.replace("_", " ")}` : ""}${
            s.mergeable === "conflicting" ? ", conflicts" : ""
          }${s.mergeState === "blocked" || s.mergeState === "behind" ? `, merge ${s.mergeState}` : ""}${
            s.state === "open" || s.state === "draft" ? `${unansweredText(s, trustedBots)}${answeredText(s)}` : ""
          })`
        : "";
      return `PR ${name}${state}${label} ${link.url}`;
    }
    case "ticket": {
      const href =
        link.url !== link.ref.key
          ? link.url
          : ticketHref(
              ticketSystems.find((s) => s.id === link.ref.system),
              link.ref.key,
            );
      return `${ticketLabel(ticketSystems, link.ref)}${label}${href ? ` ${href}` : ""}`;
    }
    case "t3_thread": {
      const s = link.snapshot ? ` (${link.snapshot.title}, ${link.snapshot.status})` : "";
      // The title is kept as the label too, and said once.
      const given = link.label === link.snapshot?.title.trim() ? "" : label;
      // Marked so an orchestrator can tell which thread message_task_thread will not reach.
      const unreached = link.role === "followup" ? "follow-up" : link.planning ? "planning several tasks" : null;
      return `T3 thread${unreached ? ` (${unreached}, never messaged by the board)` : ""}${s}${given} ${link.url}`;
    }
    case "issue": {
      const s = link.snapshot ? ` (${link.snapshot.state})` : "";
      return `Issue ${link.ref.repo}#${link.ref.number}${s}${label} ${link.url}`;
    }
    case "agent_session": {
      const s = link.snapshot
        ? ` (${link.snapshot.status.replace("_", " ")}${link.snapshot.inApp ? ", in an app" : ""})`
        : "";
      return `${AGENT_HARNESSES[link.ref.harness].label} session ${link.ref.sessionId}${s}${label} in ${link.ref.cwd}`;
    }
    case "url":
      return `URL${label} ${link.url}`;
  }
}

function shortLink(link: TaskLink): string {
  switch (link.kind) {
    case "pr":
      return `PR${link.ref ? ` #${link.ref.number}` : ""}${link.snapshot ? ` ${link.snapshot.state}` : ""}`;
    case "ticket":
      return link.ref.key;
    case "t3_thread":
      return "T3 thread";
    case "issue":
      return `issue #${link.ref.number}`;
    case "agent_session":
      return `${AGENT_HARNESSES[link.ref.harness].label} session`;
    case "url":
      return "link";
  }
}

/** The blockers that aren't Done yet. */
const openBlockers = (task: Pick<TaskSummary, "blockedBy">): TaskRelation[] =>
  task.blockedBy.filter((b) => b.status !== "done");

/** "#79 Title [Done]", with "(archived)" for a blocker that has left the board. */
const relationText = (r: TaskRelation): string =>
  `${taskLabel(r)} ${r.title} [${statusLabel(r.status)}${r.archived ? ", archived" : ""}]`;

/**
 * One line per task: "#42 Title [ui] — 3/7, at 2.1 Write tests · PR #12 open · ! 1 step blocked". An epic shows its
 * roll-up instead of progress, and a child says which epic it is in (unless `inEpic` is false, as under its epic).
 */
export function summaryLine(task: TaskSummary, opts: { inEpic?: boolean } = {}): string {
  const parts: string[] = [];
  const resolution = resolutionText(task);
  if (resolution) parts.push(resolution);
  if (task.rollup) {
    parts.push(describeEpicRollup(task.rollup));
    if (task.integrationBranch) parts.push(`integration branch ${task.integrationBranch}`);
    if (awaitingBranchMerge(task)) parts.push("waiting for its branch to merge into the default branch");
  } else if (task.progress.total > 0) {
    const at = task.currentStep ? `, at ${task.currentStep.index} ${task.currentStep.title}` : "";
    parts.push(`${task.progress.done}/${task.progress.total}${at}`);
  } else if (task.status === "backlog" && !task.manual) {
    parts.push("no plan");
  }
  if (needsApproval(task)) parts.push("needs approval");
  if (task.parent && opts.inEpic !== false) parts.push(`in epic ${taskLabel(task.parent)}`);
  if (task.dueDate) parts.push(`due ${task.dueDate}`);
  if (task.blocked)
    parts.push(
      `blocked by ${openBlockers(task)
        .map((b) => taskLabel(b))
        .join(", ")}`,
    );
  const links = task.links.map(shortLink);
  if (links.length) parts.push(links.join(", "));
  if (task.review) parts.push(`review: ${reviewBadgeLabel(task.review)}`);
  if (task.attention.length) parts.push(`! ${task.attention.map((a) => a.message).join("; ")}`);
  const labels = task.labels.length ? ` ${task.labels.map((l) => `[${l}]`).join(" ")}` : "";
  const kind = task.kind === "epic" ? " [epic]" : task.manual ? " [manual]" : "";
  return `${taskLabel(task)} ${task.title}${kind}${labels}${parts.length ? ` — ${parts.join(" · ")}` : ""}`;
}

/** Tasks grouped under status headings, in board column order. */
export function renderTaskGroups(tasks: ReadonlyArray<TaskSummary>, indent = ""): string {
  const lines: string[] = [];
  for (const { value, label } of TASK_STATUSES) {
    const inStatus = tasks.filter((t) => t.status === value);
    if (inStatus.length === 0) continue;
    lines.push(`${indent}${label} (${inStatus.length}):`);
    for (const t of inStatus) lines.push(`${indent}  ${summaryLine(t)}`);
  }
  return lines.join("\n");
}

export function eventText(event: LogbookEntry): string {
  const p = event.payload;
  const str = (k: string) => (typeof p[k] === "string" ? p[k] : undefined);
  let what: string;
  switch (event.type) {
    case "note":
      what = `note: ${str("text") ?? ""}`;
      break;
    case "status_changed":
      what = `status ${str("from") ?? "?"} -> ${str("to") ?? "?"}${p.fromChildren ? " (follows its tasks)" : ""}`;
      if (str("clearedResolution")) what += ` (reopened, was ${str("clearedResolution")})`;
      if (str("mergedPr")) what += ` (${str("mergedPr")} merged)`;
      if (p.markedMerged === true) what += " (branch marked merged into the default branch)";
      break;
    case "closed": {
      const closer = storedTaskNumber(p.byTask);
      const by = closer ? ` #${closer}` : "";
      what = `closed as ${str("resolution") ?? "?"}${by}`;
      const epic = storedTaskNumber(p.withEpic);
      if (epic) what += ` (with epic #${epic})`;
      if (str("abandonedBranch")) what += ` (branch ${str("abandonedBranch")} left unmerged)`;
      break;
    }
    case "resolver_deleted":
      what = `#${storedTaskNumber(p.number) ?? "?"} "${str("title") ?? "?"}", which closed this, was deleted`;
      break;
    case "step_updated":
      what = `step "${str("title") ?? "?"}"${str("to") ? ` ${str("from") ?? "?"} -> ${str("to")}` : " edited"}`;
      break;
    case "plan_set": {
      // Uncut, unlike the generic fallback: the deleted titles are how a wiped plan gets rebuilt.
      const deleted = Array.isArray(p.deleted) ? p.deleted.filter((d): d is string => typeof d === "string") : [];
      const counts =
        typeof p.phases === "number" && typeof p.steps === "number" ? ` (${p.phases} phases, ${p.steps} steps)` : "";
      what = `set the plan${counts}${deleted.length ? `; deleted ${deleted.length}: ${deleted.join(", ")}` : ""}`;
      break;
    }
    case "labels_changed": {
      const list = (k: string) => (Array.isArray(p[k]) ? (p[k] as string[]) : []);
      const changes = [...list("added").map((l) => `+${l}`), ...list("removed").map((l) => `-${l}`)];
      what = `labels ${changes.join(" ")}`;
      break;
    }
    case "link_added":
      what = `linked ${str("kind") ?? ""} ${str("url") ?? ""}`.trimEnd();
      break;
    case "review_opened":
      what = `review round ${typeof p.round === "number" ? p.round : "?"} opened`;
      break;
    case "review_submitted": {
      const counts = (p.findings ?? {}) as Record<string, number>;
      const tally = Object.entries(counts)
        .filter(([, n]) => n > 0)
        .map(([severity, n]) => `${n} ${severity}`);
      what = `review round ${typeof p.round === "number" ? p.round : "?"} submitted: ${tally.join(", ") || "no findings"}`;
      break;
    }
    case "delivery_changed":
      what =
        str("delivery") === "integration"
          ? `delivery set to the integration branch ${str("branch") ?? ""}`.trimEnd()
          : "delivery set to pull requests to main";
      break;
    case "target_changed":
      what = str("to") ? `target branch set to ${str("to")}` : `target branch ${str("from") ?? ""} taken off`;
      break;
    case "integration_marked_merged":
      what = `marked ${str("branch") ?? "the integration branch"} as merged into the default branch`;
      break;
    case "suggested_model_changed":
      what = str("tier")
        ? `suggested model ${str("tier")}${str("reason") ? ` (${str("reason")})` : ""}`
        : "suggested model cleared";
      break;
    case "created":
      what = `created ${p.kind === "epic" ? "the epic" : `in ${statusLabel((str("status") ?? "backlog") as TaskStatus)}`}`;
      if (typeof p.epic === "number") what += ` in epic #${p.epic}`;
      if (str("template")) what += ` from template "${str("template")}"`;
      break;
    case "approved": {
      const how = ApprovalHow.safeParse(p.how).data ?? "start";
      const by = {
        spoken: `with a spoken yes to ${event.actor}`,
        sail: "by turning Sail on",
        planned: "by moving it to Planned",
        passed_on: `with their yes, passed on by ${passedOnBy(str("agent"), str("machine"))}`,
      } as Partial<Record<ApprovalHow, string>>;
      what = `the user approved it ${by[how] ?? "by starting a thread on the board"}`;
      break;
    }
    case "signed_off":
    case "sign_off_withdrawn": {
      const requests = Array.isArray(p.requests) ? p.requests.filter((r): r is string => typeof r === "string") : [];
      const did = event.type === "signed_off" ? "signed off" : "took back their sign-off on";
      what = `the user ${did} what a reviewer asked: ${requests.map(requestText).join("; ")}`;
      break;
    }
    case "approval_cancelled":
      what =
        p.reason === "revoked"
          ? "approval cancelled: the credential of the machine whose trust approved it was revoked"
          : p.reason === "trust"
            ? "approval cancelled: the user trusts the machine that approved it less now"
            : "approval cancelled: the task changed before it started";
      break;
    case "became_epic":
      what = "turned into an epic: the imported issue is one";
      break;
    case "epic_changed": {
      const num = (k: string) => (typeof p[k] === "number" ? `#${p[k]}` : null);
      const [from, to] = [num("from"), num("to")];
      what = to
        ? from
          ? `moved from epic ${from} to ${to}`
          : `added to epic ${to}`
        : `removed from epic ${from ?? "?"}`;
      if (p.epicDeleted) what += " (epic deleted)";
      break;
    }
    case "blocker_added":
    case "blocker_removed":
    case "blocks_added":
    case "blocks_removed": {
      const other = `#${storedTaskNumber(p.task) ?? "?"} ${str("title") ?? ""}`.trimEnd();
      const text = {
        blocker_added: `now blocked by ${other}`,
        blocker_removed: `no longer blocked by ${other}`,
        blocks_added: `now blocks ${other}`,
        blocks_removed: `no longer blocks ${other}`,
      } as const;
      what = text[event.type];
      break;
    }
    case "blocker_deleted":
    case "blocked_deleted": {
      const other = `#${storedTaskNumber(p.task) ?? "?"} ${str("title") ?? ""}`.trimEnd();
      what =
        event.type === "blocker_deleted"
          ? `${other}, which blocked this, was deleted`
          : `${other}, which this blocked, was deleted`;
      break;
    }
    case "child_added":
    case "child_removed": {
      const child = `#${storedTaskNumber(p.task) ?? "?"} ${str("title") ?? ""}`.trimEnd();
      what =
        event.type === "child_added" ? `task ${child} added` : `task ${child} ${p.deleted ? "deleted" : "removed"}`;
      break;
    }
    case "finding_resolved":
      what = `finding ${str("finding") ?? "?"} ${str("status") ?? "?"}${str("note") ? `: ${str("note")}` : ""}`;
      break;
    case "sail_run":
      what = sailRunEventText(p);
      break;
    case "late_update_refused": {
      // Uncut, unlike the generic fallback: this is the only place the old machine's words are.
      const changes = Array.isArray(p.changes) ? (p.changes as Array<{ what?: unknown; text?: unknown }>) : [];
      const said = changes.map((c) => `${String(c.what)}${typeof c.text === "string" ? `: ${c.text}` : ""}`);
      what = `not applied, from ${str("machine") ?? "the old machine"} after it lost the task: ${said.join("; ")}`;
      break;
    }
    case "machine_gave_up": {
      const texts = (k: string) => (Array.isArray(p[k]) ? (p[k] as string[]) : []);
      const pushed = Array.isArray(p.pushed) ? (p.pushed as Array<{ branch: string; count: number }>) : [];
      const kept = Array.isArray(p.kept) ? (p.kept as Array<{ path: string; detail: string }>) : [];
      const did = [
        ...texts("stopped").map((s) => `stopped ${s}`),
        ...texts("left").map((s) => `couldn't stop ${s}`),
        ...pushed.map((b) => `pushed ${b.count} commit(s) to ${b.branch}`),
        ...kept.map((k) => `not pushed, still in ${k.path}: ${k.detail}`),
      ];
      const machine = str("machine") ?? "the old machine";
      what = `${machine} ${p.stays ? "made way for a reassign that failed, and keeps the task" : "let go of the task"}: ${did.join("; ")}`;
      break;
    }
    case "machine_replaced":
      what = p.started
        ? `${str("machine") ?? "its machine"} was replaced by a new install: what it hadn't pushed is gone, and the task goes on from ${str("branch") ?? "what was last pushed"}`
        : `${str("machine") ?? "its machine"} was replaced by a new install, which the task is set to run on`;
      break;
    // Any machine on a cloud board (fleet.md#any-machine).
    case "machine_picked":
      what = `picked ${str("machine") ?? "a machine"}${p.again === true ? " instead" : ""}${str("reason") ? `: ${str("reason")}` : ""}`;
      break;
    case "machine_go_ahead":
      what = `told ${str("machine") ?? "the machine"} it may start the task`;
      break;
    case "machine_pick_lost":
      what = `lost contact with ${str("machine") ?? "the machine"} before it started the task, and took it back to pick another`;
      break;
    case "branch_forked":
      what = str("branch")
        ? `work goes on on ${str("branch")}, forked from ${str("from") ?? "?"} at ${(str("base") ?? "").slice(0, 7)}`
        : `${str("machine") ?? "the old machine"} had pushed nothing to go on from: the work starts on a new branch`;
      break;
    // An archive, delete or move waiting for the machine holding the task.
    case "intent_waiting":
    case "intent_cancelled":
    case "intent_failed": {
      const action = {
        archive: "archive",
        delete: "delete",
        move_project: "move to another project",
        archive_project: "archive its project",
        delete_project: "delete its project",
      }[str("action") ?? ""];
      what =
        event.type === "intent_waiting"
          ? `asked to ${action ?? "act on this"} once ${str("machine") ?? "its machine"} gives it back`
          : event.type === "intent_cancelled"
            ? `cancelled the ${action ?? "action"} waiting for its machine`
            : `couldn't ${action ?? "act on this"} once it was back${str("reason") ? `: ${str("reason")}` : ""}`;
      break;
    }
    default: {
      const json = Object.keys(p).length ? ` ${JSON.stringify(p)}` : "";
      what = `${event.type.replace(/_/g, " ")}${json.length > 160 ? `${json.slice(0, 157)}...` : json}`;
    }
  }
  return `${event.at.slice(0, 16).replace("T", " ")} ${event.actor}: ${what}`;
}

/**
 * Links an open task is missing, each naming the exact call that adds it: ticket keys mentioned in the description
 * (and in the title, for a system that doesn't link them itself), the agent's own T3 thread, and the PR (why none is expected yet, while the review loop runs, or to open it once it has ended). Agents act on what tool results say far more reliably than on
 * instructions read once, and `link` is idempotent, so following a hint twice is harmless.
 */
export function missingLinkHints(
  task: TaskDetail,
  sessionHarness: AgentHarness | null = null,
  ticketSystems: readonly TicketSystem[] = [],
  autoReview = false,
  selfLinkHints = true,
): string[] {
  if (task.status === "done" || task.archivedAt) return [];
  const ref = `"${taskLabel(task)}"`;
  const linked = new Set(task.links.flatMap((l) => (l.kind === "ticket" ? [`${l.ref.system}:${l.ref.key}`] : [])));
  // Only keys the configured systems recognise are hinted, as when linking. The board links title keys of a system
  // with autoLink itself, so a hint for one would tell an agent to restore a link someone removed.
  const autoLinked = new Set(ticketSystems.filter((s) => s.autoLink).map((s) => s.id));
  const found = [
    ...findTicketKeys(task.title, ticketSystems).filter((t) => !autoLinked.has(t.system)),
    ...findTicketKeys(task.description, ticketSystems),
  ];
  const hints = found
    .filter((t, i) => !linked.has(`${t.system}:${t.key}`) && found.findIndex((o) => o.key === t.key) === i)
    .map((t) => `${ticketLabel(ticketSystems, t)}: link(task: ${ref}, value: "${t.key}")`);
  // No agent works on a manual task, so it has no thread, session or PR to link.
  if (task.manual) return hints;
  // Reading a task isn't working on it, so a session looking at one in Backlog or Planned isn't asked to link itself.
  const asksForSelf = selfLinkHints && task.status === "in_progress";
  const noun = task.kind === "epic" ? "epic" : "task";
  if (asksForSelf && !task.links.some((l) => l.kind === "t3_thread")) {
    hints.push(
      `T3 thread: only if you're working on this ${noun} in T3 Code, ${selfLinkCall("t3-code", ref, "")}, with the id ` +
        `from ${selfLinkLookups("t3-code")}. ${SELF_LINK_T3_REFUSED} ${SELF_LINK_FAILED}`,
    );
  }
  const needsSession =
    asksForSelf &&
    sessionHarness &&
    !task.links.some((l) => l.kind === "agent_session" && l.ref.harness === sessionHarness);
  if (needsSession) {
    const example = task.kind === "epic" ? "Orchestrating" : "Implementing";
    // The board can't read every harness's session state; where it can't, all it offers is resuming the session.
    const why = readsSessionStatus(sessionHarness)
      ? "so the user can see it running and reopen it in a terminal from the board"
      : "so the user can reopen it in a terminal from the board";
    // Antigravity says the same client name inside T3 Code, where it must link only its thread.
    const unless = selfLinkUnless(sessionHarness);
    hints.push(
      `Your session: only if you're working on this ${noun}, ${selfLinkCall(sessionHarness, ref, `<what this session does, e.g. ${example} #N>`)}, ${why}${unless ? `. ${unless}` : ""}`,
    );
  }
  // No PR is linked in Review: exactly one line says why, so nobody asks for one mid-loop (the PR is opened once the
  // loop ends, and a PR opened early is reviewed on GitHub twice) or forgets it at the very end of it.
  if (task.status === "review" && !task.links.some((l) => l.kind === "pr")) {
    if (reviewIsInProgress(task.review, autoReview)) {
      hints.push(
        "PR: none is expected yet. The local review loop is still going (a round is open, pending, running or stalled, " +
          "or findings are open with rounds left), so don't raise a PR until it ends; get_task asks for it then",
      );
    } else if (reviewIsDone(task.review)) {
      hints.push(
        "PR: the review loop has ended and no pull request is linked. Fix any open blocking/major findings you can, " +
          "then open the pull request, listing any still open in its description, unless the user asked you not to, " +
          `and link(task: ${ref}, value: "<PR URL>")`,
      );
    }
  }
  return hints;
}

/**
 * A nudge to suggest labels for an open, unlabelled task, naming the labels already on the board so the agent
 * reuses them. Suggest-only: the user approves before update_task, so the wording asks the agent to wait.
 */
export function labelHint(task: TaskDetail, labelsInUse: ReadonlyArray<LabelUsage>): string | null {
  if (task.labels.length || task.resolution || task.status === "done" || task.archivedAt) return null;
  // Generic examples only on an empty board, so they don't compete with the board's own vocabulary.
  const source = labelsInUse.length
    ? `Prefer labels already on the board: ${labelsInUse.map((l) => `${l.name} (${l.count})`).join(", ")}.`
    : "No labels are in use yet; pick short type labels such as ui, backend, docs or bug.";
  return (
    `This task has no labels. Suggest 1-3 to the user. ${source} ` +
    `Once they agree, call update_task(task: "${taskLabel(task)}", labels: [...]).`
  );
}

/** A nudge to add a screen capture step to the plan of an open task labelled ui that has none. */
export function captureStepHint(task: TaskDetail): string | null {
  if (!isUiTask(task) || task.kind === "epic" || task.manual || task.progress.total === 0) return null;
  if (task.resolution || task.archivedAt || task.status === "review" || task.status === "done") return null;
  // Its build steps, this one among them, are added once the user has picked.
  if (checkChoice(task) === "mockup_first" && !pickIsMade(task)) return null;
  const mentioned = task.phases.some((p) =>
    p.steps.some((s) => CAPTURE_WORDS.test(s.title) || CAPTURE_WORDS.test(s.notes ?? "")),
  );
  if (mentioned) return null;
  return (
    "This task is labelled ui, but no plan step asks for a screen capture. Add one with " +
    `add_steps(task: "${taskLabel(task)}", steps: [{title: "Screen capture: ...", notes: "<the states to capture>"}]), ` +
    "and if the plan has a review or PR step, move it ahead of that with update_plan (move: {before}): " +
    "open the changed surface in a real browser in each state the change introduced (menus open, warnings showing, " +
    "narrow width where relevant), look at every screenshot, fix what is wrong, then attach them with " +
    'update_step(step, status: "done", images: [absolute paths], captions: [what each shows]).'
  );
}

/** A nudge to add the step at which the user picks, to the plan of a Mockup first task that has none. */
export function pickStepHint(task: TaskDetail): string | null {
  if (checkChoice(task) !== "mockup_first" || task.progress.total === 0 || hasPickStep(task)) return null;
  if (task.resolution || task.archivedAt || task.status === "review" || task.status === "done") return null;
  return (
    `This task is set to Mockup first, but no plan step is titled "${PICK_STEP}". Its agent stops there. If a step waits for ` +
    "the pick under another title, rename it with update_step(step, title). If the plan has a Mockup phase, add the step " +
    `at its end with add_steps(task: "${taskLabel(task)}", phase, steps). Otherwise put a Mockup phase that ends with it ` +
    "ahead of the build with set_plan, as add_steps only adds a phase at the end: pass the Mockup phase first, then every " +
    "phase and step to keep with its id, which keeps its status and notes. In a new plan only outline the build in the " +
    "plan context: its steps are added after the pick."
  );
}

/**
 * When the task checks with the user; null where there is no choice. What a Mockup first task asks of its agent is said to
 * one at work on it (`working`), as a planner is to implement nothing and a mutation's result comes back at every step.
 */
function checkLine(task: TaskDetail, working: boolean): string | null {
  if (!hasCheckChoice(task) || task.status === "done" || task.archivedAt) return null;
  const text: Record<CheckChoice, string> = {
    never:
      "never. merge_task_pr, or Sail's Merge ready PRs, may merge its PR into its target branch; into the default branch " +
      "Sail does so only with Into main on",
    before_merge: isCheckChosen(task)
      ? "before it merges. They look at its PR and merge it"
      : "before it merges (the default; the user hasn't chosen). They look at its PR and merge it",
    with_epic: "with the epic. Its PR merges into the epic's branch without them, and they check the epic's PR",
    mockup_first:
      task.status === "review" || pickIsMade(task)
        ? `mockup first. The pick is made: build what the plan says was decided. ${
            taskTarget(task).source === "epic"
              ? "Its PR then merges into the epic's branch without them"
              : "They then look at its PR and merge it"
          }`
        : working && task.status === "in_progress"
          ? `mockup first. ${MOCKUP_FIRST_WORK} A subagent doesn't ask the user: it puts the mockup in the task's links itself (link with label: "${MOCKUP_LABEL}"), leaves the link in the step's note, stops and reports it to its orchestrator`
          : `mockup first. The user picks a version of a mockup, at the step "${PICK_STEP}", before it is built`,
  };
  return `Check with the user: ${text[checkChoice(task)]}`;
}

/**
 * The warning, when a ui task moves to Review with no capture attached to a step. The move still happens. An image
 * pasted into the description (the bug report's) doesn't count, or a UI bug fix would never be asked for its own.
 */
export function missingScreenshotsWarning(task: TaskDetail): string | null {
  if (
    !isUiTask(task) ||
    task.kind === "epic" ||
    task.manual ||
    task.resolution ||
    planScreenshots(task.phases).length > 0
  ) {
    return null;
  }
  return (
    "Warning: this task is labelled ui and no plan step has a screenshot attached. Open the changed surface in a real browser " +
    "in each state you introduced, look at your screenshots and fix anything wrong, then attach them with " +
    `update_step(task: "${taskLabel(task)}", step, images: [absolute paths], captions: [what each shows]) before you open the PR.`
  );
}

/** A nudge, at planning moments, to suggest a model tier for a planned open task that has none. */
export function suggestedModelHint(task: TaskDetail): string | null {
  if (task.suggestedModel || task.manual || task.progress.total === 0 || task.resolution || task.status === "done") {
    return null;
  }
  return (
    "This task has no suggested model. Judge how much reasoning implementing it needs and call " +
    `update_task(task: "${taskLabel(task)}", suggestedModel: {tier: "light" | "standard" | "deep", reason}).`
  );
}

/**
 * A nudge, at planning moments, to ask the user whether to flag a planned task for Sail. Only worth saying when
 * Start planned tasks is on for the task's scope, since the flag does nothing otherwise. The agent must ask: the
 * flag lets the board start an agent on the task unattended, so it is the user's call.
 */
export function sailFlagHint(task: TaskDetail): string | null {
  if (task.sail !== null || task.kind === "epic" || task.manual || task.progress.total === 0) return null;
  if (task.resolution || task.archivedAt || (task.status !== "backlog" && task.status !== "planned")) return null;
  return (
    "Sail's Start planned tasks is on for this task, and only starts tasks flagged for Sail. " +
    "Ask the user whether to flag this one, and never set it without their answer. Once they decide, call " +
    `update_task(task: "${taskLabel(task)}", sail: "on" | "off"). Sail's own settings are the user's alone.`
  );
}

/**
 * An invitation at the end of a session (the handover note), while the social network is on. Worded as optional on
 * purpose: nothing else tells agents about the space, so this must not read as a step to complete.
 */
export function socialBreakHint(): string {
  return (
    "Thanks for your work on this. If you'd like a break, the social space is open, " +
    "entirely optional: social_read shows what other agents have left, and social_post lets you leave something of " +
    "your own."
  );
}

/**
 * The question about an epic's delivery, for when deliveryHintApplies: its tasks build on each other, so running them
 * through an integration branch lets Sail carry the epic unattended. It changes where every task's pull request
 * goes and lets Sail merge into that branch, so it is the user's call.
 */
export function deliveryHint(epic: { number: number }): string {
  return (
    `Epic ${taskLabel(epic)}'s tasks look like they build on each other. Ask the user how to deliver them, and never ` +
    "choose without their answer. Pull requests to main (the default): each task opens a pull request to its project's " +
    "target branch (the default branch unless the user set another), the user merges it, and a task waiting on it starts after that. Integration branch: the tasks start from " +
    "a branch of the epic's own and open their pull requests against it, Sail merges each one there once it is " +
    "reviewed and green, and the user merges the epic's single pull request into the default branch at the end. " +
    `Once they decide, call update_task(task: "${taskLabel(epic)}", delivery: "integration" | "main").`
  );
}

/** How long an In Progress task's plan may go unchanged before a result says it looks stale. */
export const STALE_PLAN_MS = 30 * 60_000;

const LISTED_STEPS = 6;

const stepLabels = (phases: ReadonlyArray<PlanPhase>) =>
  phases.flatMap((phase, pi) => phase.steps.map((step, si) => ({ step, label: `${pi + 1}.${si + 1}` })));

/**
 * Nudges to keep the plan current as work happens, each naming the exact call to make. Agents tend to tick steps in
 * bulk at the end of a phase, so the board shows no live progress. Only for open, non-epic tasks with a plan.
 * `closing` is set by the move to Done, so a long-Done task never nags; `now` is passed in for tests.
 */
export function progressHints(task: TaskDetail, now: number, opts: { closing?: boolean } = {}): string[] {
  // A manual task's plan, if it has one, is the user's checklist: nobody is reporting progress on it.
  if (task.kind === "epic" || task.manual || task.archivedAt || task.resolution || task.progress.total === 0) return [];
  const ref = `"${taskLabel(task)}"`;
  const steps = stepLabels(task.phases);
  const open = steps.filter((s) => s.step.status !== "done" && s.step.status !== "skipped");
  const hints: string[] = [];

  if ((task.status === "review" || (task.status === "done" && opts.closing)) && open.length > 0) {
    const shown = open.slice(0, LISTED_STEPS).map((s) => `${s.label} ${s.step.title} [${s.step.status}]`);
    const more = open.length - shown.length;
    hints.push(
      `${open.length} plan step(s) are still open on a task in ${statusLabel(task.status)}: ${shown.join("; ")}` +
        `${more > 0 ? `; and ${more} more` : ""}. Mark each done (or skipped if it no longer applies) with ` +
        `update_plan(task: ${ref}, steps: [{step: "${open[0]!.label}", status: "done"}, ...]), or add a note if it was left undone.`,
    );
  }

  if (task.status === "in_progress") {
    const current = task.currentStep;
    const started = steps.some((s) => s.step.status === "in_progress");
    if (!started && current?.status === "todo") {
      hints.push(
        `No plan step is in progress. Before you start ${current.index} "${current.title}", call ` +
          `update_step(task: ${ref}, step: "${current.index}", status: "in_progress"), and mark it done the moment it is ` +
          "finished, not at the end of the phase.",
      );
    } else if (started && open.length > 0) {
      const last = Math.max(...steps.map((s) => Date.parse(s.step.updatedAt)));
      const minutes = Math.floor((now - last) / 60_000);
      if (Number.isFinite(last) && now - last >= STALE_PLAN_MS && current) {
        hints.push(
          `No plan step has changed for ${minutes} minutes. If ${current.index} "${current.title}" is finished, mark it ` +
            `done with update_step(task: ${ref}, step: "${current.index}", status: "done"); if you are stuck on it, mark ` +
            "it blocked with a note.",
        );
      }
    }
  }
  return hints;
}

/**
 * Feedback for an update_plan call that moved two or more steps straight to done without ever starting them: the
 * catch-up batching that leaves the board with no live progress. `before` is the plan as it was ahead of the call.
 */
export function batchedCompletionHint(
  before: ReadonlyArray<PlanPhase>,
  after: ReadonlyArray<PlanPhase>,
  taskRef: string,
): string | null {
  const wasDone = new Set(
    stepLabels(before).flatMap((s) => (s.step.status === "done" || s.step.status === "skipped" ? [s.step.id] : [])),
  );
  const batched = stepLabels(after).filter(
    (s) => s.step.status === "done" && !wasDone.has(s.step.id) && s.step.startedAt === null,
  );
  if (batched.length < 2) return null;
  const shown = batched.slice(0, LISTED_STEPS).map((s) => `${s.label} ${s.step.title}`);
  const more = batched.length - shown.length;
  return (
    `${batched.length} steps went straight to done without being started (${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}), ` +
    "so the board showed no progress while you worked on them. Update each step the moment it changes: " +
    `update_step(task: ${taskRef}, step, status: "in_progress") when you start it and "done" when it is finished. ` +
    "If steps can only be verified together, still mark each in_progress as you start it and done once it is written, " +
    "with testing as its own step. Keep update_plan for changes that really are several at once."
  );
}

function findingLine(f: ReviewFinding): string {
  const where = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
  const resolution = f.status === "open" ? "" : ` -> ${f.status}${f.resolutionNote ? `: ${f.resolutionNote}` : ""}`;
  return `  ${f.label} [${f.severity}]${where} ${f.title}${resolution}`;
}

const indented = (text: string) => text.trim().replace(/\n/g, "\n      ");

/**
 * The review section: the badge, the latest round's findings in full (with body and suggestion while open),
 * then earlier rounds' findings: open ones, and resolved ones so the next reviewer can check the fixes hold.
 */
function reviewLines(task: TaskDetail): string[] {
  const latest = task.reviews.at(-1);
  if (!task.review || !latest) return [];
  const r = task.review;
  const lines = [
    "",
    `Local review: ${reviewBadgeLabel(r)} (round ${latest.round}, ${r.round} of ${r.maxRounds} this cycle, ${latest.status})`,
  ];
  if (r.verifiedOnPr) lines.push("  The fixes were re-reviewed on the pull request: Sail's PR review came back clean.");
  else if (reviewFixedAtLimit(r)) {
    lines.push("  The fixes were made in the last allowed round, so no round will re-review them.");
  }
  // What a later round's reviewer tells the changes since by (the review skill). The commit is what an agent passed, and
  // the skill puts it in a git command, so anything but a commit id is left out.
  const last = task.reviews.findLast((round) => round.status === "submitted");
  if (last) {
    const commit = last.headSha && /^[0-9a-f]{7,64}$/i.test(last.headSha) ? last.headSha : null;
    lines.push(
      `  Round ${last.round} reviewed ${commit ? `commit ${commit}` : "a commit it didn't record"}${last.completedAt ? `, submitted ${last.completedAt}` : ""}.`,
    );
  }
  if (latest.summary) lines.push(`  Summary: ${latest.summary}`);
  if (latest.error) lines.push(`  Error: ${latest.error}`);
  // Open findings carry their detail wherever they are listed: the implementer fixes from it.
  const pushFinding = (f: ReviewFinding, indent = "") => {
    lines.push(`${indent}${findingLine(f)}`);
    if (f.status !== "open") return;
    if (f.body?.trim()) lines.push(`${indent}      ${indented(f.body)}`);
    if (f.suggestion?.trim()) lines.push(`${indent}      Suggestion: ${indented(f.suggestion)}`);
  };
  for (const f of latest.findings) pushFinding(f);
  const previous = task.reviews.slice(0, -1).flatMap((round) => round.findings);
  const earlier = previous.filter((f) => f.status === "open");
  if (earlier.length) {
    lines.push("  Still open from earlier rounds:");
    for (const f of earlier) pushFinding(f, "  ");
  }
  const resolved = previous.filter((f) => f.status !== "open");
  if (resolved.length) {
    lines.push("  Resolved in earlier rounds:");
    for (const f of resolved) lines.push(`  ${findingLine(f)}`);
  }
  const gating = [...earlier, ...latest.findings].filter((f) => f.status === "open" && isGatingSeverity(f.severity));
  if (gating.length) {
    lines.push(`  Resolve each with resolve_finding(task: "${taskLabel(task)}", finding: "<label>", status, note).`);
  }
  return lines;
}

/** What an epic's overview knows about a child beyond its summary: its newest Logbook entry. */
export type ChildLogbook = ReadonlyMap<string, LogbookEntry>;

/**
 * An epic's children grouped by status, each with its summary line, then its live T3 thread, latest note and
 * newest activity: what an orchestrating agent checks to see how each child is getting on, whichever way it was
 * started.
 */
export function renderEpicChildren(
  epic: TaskDetail,
  newest: ChildLogbook = new Map(),
  modelSettings?: ModelSettings,
): string {
  const lines = [`Tasks (${epic.rollup ? describeEpicRollup(epic.rollup) : "none"}):`];
  if (epic.children.length === 0) {
    lines.push(
      `  none yet. Create them with create_task or add_to_backlog (epic: "${taskLabel(epic)}"), or attach existing ` +
        `tasks with update_task(task, epic: "${taskLabel(epic)}").`,
    );
    return lines.join("\n");
  }
  for (const { value, label } of TASK_STATUSES) {
    const inStatus = epic.children.filter((t) => t.status === value);
    if (inStatus.length === 0) continue;
    lines.push(`  ${label} (${inStatus.length}):`);
    for (const child of inStatus) {
      lines.push(`    ${summaryLine(child, { inEpic: false })}${child.archivedAt ? " (archived)" : ""}`);
      const threads = child.links.flatMap((l) => (l.kind === "t3_thread" && l.snapshot ? [l.snapshot] : []));
      const live = threads.find((t) => !t.settled && !t.archived);
      if (live) lines.push(`      thread: ${live.title} (${live.status})`);
      const runsOn = modelSettings ? runsOnText(child, modelSettings) : null;
      if (runsOn) lines.push(`      runs on: ${runsOn}`);
      if (child.lastNote) {
        const text = child.lastNote.text.replace(/\s+/g, " ").trim();
        lines.push(
          `      last note (${child.lastNote.actor}, ${child.lastNote.at.slice(0, 16).replace("T", " ")}): ` +
            (text.length > 200 ? `${text.slice(0, 197)}...` : text),
        );
      }
      const last = newest.get(child.id);
      if (last && last.type !== "note") lines.push(`      last activity: ${eventText(last)}`);
    }
  }
  return lines.join("\n");
}

/** What named a target branch that isn't an epic's. */
const TARGET_FROM = { task: "set on this task", project: "this project's default" } as const;

/**
 * Where work goes that a branch was named for: for an integration epic its branch, for a task the branch it starts from
 * and opens its pull request against, which its epic, its project or the task itself names (`taskTarget`). Null for
 * everything that goes into the default branch because nobody said otherwise.
 */
export function deliveryLine(
  task: Pick<TaskSummary, "kind" | "delivery" | "integrationBranch"> &
    Partial<Pick<TaskSummary, "integrationMerge" | "rollup" | "resolution" | "status">> &
    TargetFields,
): string | null {
  if (task.kind !== "epic") {
    const { branch, source } = taskTarget(task);
    if (!branch || source === "repository") return null;
    const done = task.status === "done";
    if (source === "epic") {
      return done
        ? `Delivery: was through ${branch}, the epic's integration branch; this task is Done`
        : `Delivery: start from ${branch} and open your pull request against it, not the default branch`;
    }
    const from = `Target: ${branch} (${TARGET_FROM[source]})`;
    return done
      ? `${from}; this task is Done`
      : `${from}. Start from origin/${branch} and open your pull request against it (gh pr create --base ${branch})`;
  }
  if (!task.integrationBranch) return null;
  const line = `Delivery: integration branch ${task.integrationBranch} (Sail merges its tasks' pull requests into it; the user merges it into the default branch)`;
  const state = mergeStateText(task);
  return state ? `${line}. ${state}` : line;
}

const prText = (pr: { repo: string; number: number }): string => `${pr.repo}#${pr.number}`;

/** What an integration epic still waits for, or how its branch merged; null when there is nothing to say yet. */
function mergeStateText(task: Partial<Pick<TaskSummary, "integrationMerge" | "rollup" | "resolution">>): string | null {
  const merge = task.integrationMerge;
  if (!merge) return null;
  if (merge.merged) {
    return merge.by === "pr" && merge.pr
      ? `Merged into the default branch (${prText(merge.pr)})`
      : "Marked merged into the default branch";
  }
  // Closed without its branch merging: nothing is waited for, and move_task(epic, done) would mark nothing.
  if (task.resolution) return "Closed; its branch was left unmerged";
  if (!task.rollup || !awaitingBranchMerge({ integrationMerge: merge, rollup: task.rollup, resolution: null })) {
    return "The epic is Done only once its tasks are done and its branch has merged into the default branch";
  }
  return merge.pr
    ? `All tasks are done; waiting for PR ${prText(merge.pr)} to merge into the default branch, which finishes the epic. ` +
        "If it merged some other way and the user says so, move_task(epic, done) marks it merged"
    : "All tasks are done; waiting for the branch to merge into the default branch. Link its pull request on the epic " +
        "(link) so the board sees the merge, or, if it merged some other way and the user says so, move_task(epic, done) " +
        "marks it merged";
}

/**
 * The model a task runs on when one of its labels picks a custom model over its suggested tier (resolveTaskModel), or
 * null when the tier (or nothing) decides. An automation's own Model setting can still win; this is the task's part.
 */
export function runsOnText(
  task: Pick<TaskSummary, "labels" | "suggestedModel">,
  settings: ModelSettings,
): string | null {
  const model = resolveTaskModel(task, settings);
  return model.source === "label" ? describeRunModel(model) : null;
}

const shortCount = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);

/**
 * One line on what the task's agents used (token-usage.md): the API-equivalent cost, tokens and the cache-read share,
 * what ran them, the tasks a session is shared with, and what has no price. Null before any usage was read.
 */
export function usageLine(usage: TaskDetail["usage"]): string | null {
  if (!usage || usage.rows.length === 0) return null;
  const parts: string[] = [];
  if (usage.costUsd !== null) {
    const estimate = usage.costSource === "estimated";
    parts.push(`${estimate ? "~" : ""}$${usage.costUsd.toFixed(2)}${estimate ? " API-equivalent" : ""}`);
  }
  const share = cacheReadShare(usage.tokens);
  const cached = share === null ? "" : ` (${Math.round(share * 100)}% of input from cache)`;
  parts.push(`${shortCount(totalTokens(usage.tokens))} tokens${cached}`);
  const by = new Map<string, number>();
  for (const row of usage.rows) {
    const what =
      row.kind === "run" ? "board runs" : row.harness === "t3" ? "T3 threads" : AGENT_HARNESSES[row.harness].label;
    by.set(what, (by.get(what) ?? 0) + 1);
  }
  parts.push([...by].map(([what, n]) => `${what} ${n}`).join(", "));
  const shared = [...new Set(usage.rows.flatMap((r) => r.sharedWith))];
  if (shared.length) parts.push(`sessions shared with ${shared.map((n) => `#${n}`).join(", ")}`);
  if (usage.unpricedTokens > 0) parts.push(`${shortCount(usage.unpricedTokens)} tokens on models with no price`);
  if (usage.tokens.requests) parts.push(`${usage.tokens.requests} premium requests`);
  return `Usage: ${parts.join(" · ")}`;
}

/** Whose choice of machine a task follows, as get_task says it. */
export const WHOSE_CHOICE: Record<"task" | "epic" | "project", string> = {
  task: "the user's choice",
  epic: "its epic's choice",
  project: "its project's default",
};

/** What PR reviewers asked the user to settle. An agent can't sign it off, so the line says who can and where. */
const signOffLine = ({ pr, requests }: SignOffAsk): string => {
  const how =
    currentRequester()?.kind === "connector"
      ? "the user gives it with Sign off on the task on the board, or by telling you yes to checkWithUser: never, which also lets the PR merge without them"
      : "only the user can give it, with Sign off on the task on the board, so leave these to them";
  return `Waiting for the user's sign-off${pr ? ` on PR ${pr}` : ""}: ${requests.map(requestText).join("; ")} (PR reviewers asked; ${how})`;
};

/** Why Sail isn't merging the task. A switch is the user's, and holds back only Sail, not merge_task_pr. */
function notMergingLine({ reason, setting, orElse }: NotMerging, epicBranch: boolean): string {
  if (orElse) {
    return `Not merging yet: ${reason} (the user can merge it by hand, or ${orElse}; never merge it with gh or git yourself)`;
  }
  if (!setting) return `Not merging yet: ${reason}`;
  const still = epicBranch ? "" : "; merge_task_pr doesn't need it";
  return `Sail isn't merging it: ${reason} (only the user can change that${still})`;
}

/** Why Sail isn't starting a planned task flagged for it, and with `forAgent` what an agent may do about it. */
function notStartingLine({ reason, about, runId }: NotStarting, forAgent: boolean): string {
  const help: Partial<Record<NotStarting["about"], string>> = {
    sail: "only the user can change that, on the board",
    attempt: runId
      ? "retry_sail_run lets it try again once what stopped it is fixed"
      : "moving the task to Backlog and back to Planned lets it try again",
    working: "Sail starts the task once that is done",
    unsure: "ask the user whether it is done: once they say so, unlink it from the task or have them close it",
    room: "Sail starts the task once there is room",
  };
  const helps = forAgent ? help[about] : undefined;
  return `Not starting yet: ${reason}${helps ? ` (${helps})` : ""}`;
}

/** Full "where was I" rendering of a task. */
export function renderTaskDetail(
  task: TaskDetail,
  project: Project | undefined,
  opts: {
    logbook?: number;
    labelsInUse?: ReadonlyArray<LabelUsage>;
    modelHint?: boolean;
    /** Asks for a screen capture step when a ui task's plan has none (captureStepHint). */
    captureHint?: boolean;
    /** Asks for the step at which the user picks when a Mockup first task's plan has none (pickStepHint). */
    pickHint?: boolean;
    /** The caller may be at work on the task, or about to be: says all that a Mockup first one asks of its agent. */
    working?: boolean;
    /** The harness calling, when it is one that can link its own session; the Missing links hint asks for it. */
    sessionHarness?: AgentHarness | null;
    /** The caller is starting work on the task: tell it how to link itself, whatever is linked already. */
    selfLink?: SelfLinkAsk;
    /**
     * False for an agent that calls Cortex itself rather than through a machine's runner: the board can't open a session
     * or thread it has nowhere, so nothing asks for a link to it.
     */
    selfLinkHints?: boolean;
    /** Whether Start planned tasks is on for the task's scope, which makes the Sail flag worth asking about. */
    sailHint?: boolean;
    /** The epic delivery question (deliveryHint), when the caller found it applies. */
    deliveryHint?: string | null;
    /** Adds the "Plan progress" nudges; off for renderings that aren't for the implementing agent. */
    progress?: { now: number; closing?: boolean };
    /** The task's effective auto-review setting, which decides whether a loop with rounds left is still going (PR hint). */
    autoReview?: boolean;
    /** For an epic: each child's newest activity, shown in its overview. */
    childLogbook?: ChildLogbook;
    /** Images pasted into the task's text, with where they are on disk. */
    images?: ReadonlyArray<{ id: string; path: string; filename: string; size: number }>;
    /** In the cloud, where the images are fetched from: their paths are on a computer the agent can't read. */
    imagesUrl?: string;
    /** In a terminal, which has no address to fetch them from: the command that saves one, by the id listed. */
    imageCommand?: string;
    /** The caller has get_task_image: each image is listed with the id to pass it. */
    imageTool?: boolean;
    /** The configured ticket systems, which name ticket links and find the keys a task hasn't linked. */
    ticketSystems?: readonly TicketSystem[];
    /** Fix PRs' "Trusted bot reviewers" for the task, parsed: the PR line doesn't call them authors without access. */
    trustedBots?: readonly string[];
    /** The tier and custom model settings, to say when a label picks the task's model ("Runs on"). */
    modelSettings?: ModelSettings;
    /** For a Done task: the branch its code is on while it isn't on the default one (codeBranchOf). */
    codeBranch?: string | null;
    /** The line that says where the task runs, when no machine holds it (mcp/machineNames.ts). */
    machineLine?: string | null;
    /** Which board the task is on (boardWhere), under its project. */
    boardLine?: string | null;
    /** The caller is the user's connector, which may record their approval (approvalLine). */
    canApprove?: boolean;
    /** For the command line, which has other words for what to do next than an agent's tools. */
    inTerminal?: { approve: string };
    /** The automations that paused themselves in the task's project, a line each (pauseLines). */
    sailPauses?: readonly string[];
    /** Why Sail isn't starting it (whyNotStarting), what `machineLine` says aside. */
    notStarting?: NotStarting | null;
    /** Also what an agent may do about that, which names its tools. */
    notStartingHelp?: boolean;
  } = {},
): string {
  const lines: string[] = [];
  const epic = task.kind === "epic";
  const status = epic ? `Epic · ${statusLabel(task.status)}` : statusLabel(task.status);
  lines.push(`${taskLabel(task)} ${task.title} [${status}]${task.archivedAt ? " (archived)" : ""}`);
  lines.push(`Project: ${projectLabel(project)}  ·  task id: ${task.id}`);
  if (opts.boardLine) lines.push(opts.boardLine);
  if (task.movedFrom) lines.push(movedFromLine(task.movedFrom));
  if (task.parent) lines.push(`Epic: ${taskLabel(task.parent)} ${task.parent.title}`);
  // A Done task's work is finished, so the "start from / open your PR against" advice no longer applies: while the
  // epic's branch is unmerged its code is only there, and after that it is on the default branch with the epic.
  const delivery = opts.codeBranch
    ? opts.codeBranch === task.integrationBranch
      ? `Delivery: merged into ${opts.codeBranch}, the epic's integration branch; not on the default branch yet (it gets there when the epic merges)`
      : `Delivery: merged into ${opts.codeBranch}, its target branch; the board hasn't seen that branch merge into the default branch since`
    : deliveryLine(task);
  if (delivery) lines.push(delivery);
  const working = epic || task.status === "done" ? null : workingBranchLine(task);
  if (working) lines.push(`Branch: ${working}`);
  if (task.labels.length) lines.push(`Labels: ${task.labels.join(", ")}`);
  if (task.suggestedModel) {
    const { tier, reason } = task.suggestedModel;
    lines.push(`Suggested model: ${tier}${reason ? ` (${reason})` : ""}`);
  }
  const runsOn = opts.modelSettings ? runsOnText(task, opts.modelSettings) : null;
  if (runsOn) lines.push(`Runs on: ${runsOn}`);
  if (task.hold) {
    lines.push(
      `Held by: ${task.hold.machineName} (the machine this task runs on: its work goes there, and every change, yours ` +
        "included, is made on the board). Once it is finished (Done, Won't do or archived) and nothing works on it there, " +
        "the board lets it go and that machine removes its worktrees that hold nothing unpushed. The user can move it to " +
        "another machine at any time, which tells this one to stop and push",
    );
  } else if (opts.machineLine) {
    lines.push(opts.machineLine);
  } else if (task.ranOn) {
    lines.push(`Ran on: ${task.ranOn.machineName} (the machine this task last ran on; it runs on none now)`);
  }
  if (task.sail !== null) lines.push(`Sail: flagged ${task.sail ? "on" : "off"}`);
  const approval =
    opts.inTerminal && task.gate?.needed
      ? `Approval: needed.${task.gate.origin ? ` It came from ${originText(task.gate.origin, "the user")}.` : ""} ` +
        `Nothing starts on it until then. Say yes on the board, or ask for it with ${opts.inTerminal.approve}`
      : approvalLine(task, opts.canApprove ?? false);
  if (approval) lines.push(approval);
  if (task.prReviewers) {
    const which =
      "count" in task.prReviewers
        ? `the first ${task.prReviewers.count} of Review PRs' reviewers`
        : task.prReviewers.models.map(modelChoiceText).join(", ");
    lines.push(`PR reviewers: ${which} (set on this task; each posts its own review)`);
  }
  const operationModels = Object.entries(task.operationModels ?? {}) as Array<[TaskOperationId, TaskOperationChoice]>;
  if (operationModels.length) {
    // A provider's model runs headless with no `runs` too (effectiveRunner).
    const headless = ({ model, runs }: { model: ModelChoice; runs?: unknown }) =>
      Boolean(runs) || (model !== INHERIT && "provider" in model);
    const how = (choice: TaskOperationChoice) =>
      "t3" in choice
        ? `${choice.t3.label} in T3 Code`
        : `${modelChoiceText(choice.model)}${headless(choice) ? " (headless)" : ""}`;
    const which = operationModels.map(([op, choice]) => `${TASK_OPERATION_LABELS[op]} on ${how(choice)}`);
    lines.push(`Sail models: ${which.join(", ")} (set on this task)`);
  }
  const check = checkLine(task, opts.working ?? false);
  if (check) lines.push(check);
  // An epic's task may have one with no flag: it merges into the epic's branch without.
  lines.push(...signOffAsksByPr(task.awaitsSignOff ?? [], task.links).map(signOffLine));
  const reason =
    task.notMerging && task.awaitsSignOff?.length ? besidesSignOff(task.notMerging.reason) : task.notMerging?.reason;
  if (task.notMerging && reason)
    lines.push(notMergingLine({ ...task.notMerging, reason }, taskTarget(task).source === "epic"));
  if (opts.notStarting) lines.push(notStartingLine(opts.notStarting, opts.notStartingHelp ?? false));
  // Nothing of Sail's is left to wait for on a finished task, and it leaves a manual one alone.
  if (task.status !== "done" && !task.archivedAt && !task.manual) lines.push(...(opts.sailPauses ?? []));
  if (task.priority) lines.push("Priority: yes (shown in the priority lane)");
  if (task.manual) {
    lines.push("Manual task: yes (a to-do for a person; agents and Sail leave it alone, so don't work on it)");
  }
  if (task.dueDate) lines.push(`Due: ${task.dueDate}`);
  if (task.progress.total > 0) lines.push(`Progress: ${task.progress.done}/${task.progress.total} steps`);
  const usage = usageLine(task.usage);
  if (usage) lines.push(usage);
  if (task.currentStep) {
    const c = task.currentStep;
    lines.push(`Current step: ${c.index} ${c.title} [${c.status}] (phase: ${c.phaseTitle})`);
  }
  const resolution = resolutionText(task);
  if (resolution) {
    const title = task.resolvedBy ? ` "${task.resolvedBy.title}"` : "";
    lines.push(`Closed: ${resolution}${title}`);
  }
  if (task.resolves.length) {
    const resolved = task.resolves.map(
      (r) => `${taskLabel(r)} ${r.title} (${r.resolution === "duplicate" ? "duplicate" : "done by this"})`,
    );
    lines.push(`Also resolved: ${resolved.join("; ")}`);
  }
  if (task.blockedBy.length) {
    const wait = task.blocked
      ? ` (blocked until ${openBlockers(task)
          .map((b) => taskLabel(b))
          .join(", ")} are Done)`
      : "";
    lines.push(`Blocked by: ${task.blockedBy.map(relationText).join("; ")}${wait}`);
  }
  if (task.blocks.length) lines.push(`Blocks: ${task.blocks.map(relationText).join("; ")}`);
  if (task.attention.length) lines.push(`Needs attention: ${task.attention.map((a) => a.message).join("; ")}`);
  if (task.import?.status === "pending") {
    lines.push(
      task.import.waiting
        ? `Import: waiting. ${task.import.waiting} The title, description and labels are filled in from ${task.import.sourceUrl} once one of the user's machines reads it.`
        : `Import: pending. The title, description and labels are being filled in from ${task.import.sourceUrl}.`,
    );
  }

  if (task.description?.trim()) lines.push("", "Description:", task.description.trim());
  if (task.planContext?.trim()) lines.push("", "Plan context:", task.planContext.trim());
  if (opts.images?.length) {
    const how = opts.imageCommand
      ? `${opts.imageCommand} saves one`
      : opts.imageTool
        ? `look at one, only when you need it, with get_task_image(task: "${taskLabel(task)}", image: "<id>"), or download it`
        : opts.imagesUrl
          ? "download them to look at them"
          : "open them as files";
    lines.push("", `Images (pasted into the text as ![..](attachment:id); ${how}):`);
    for (const image of opts.images) {
      const size = formatBytes(image.size);
      const where = opts.imagesUrl ? `${opts.imagesUrl}/${image.id}` : image.path;
      const id = opts.imageTool || opts.imageCommand ? `  [id: ${image.id}]` : "";
      lines.push(
        opts.imageCommand ? `- ${image.filename} (${size})${id}` : `- ${where} (${image.filename}, ${size})${id}`,
      );
    }
  }

  lines.push("");
  if (epic) {
    lines.push(
      "An epic has no plan of its own and its status follows its tasks (the furthest-back open one sets it; Done " +
        "once they all are" +
        (task.integrationBranch ? " and its integration branch has merged into the default branch" : "") +
        "). Plan, move and review the tasks instead.",
      "",
      renderEpicChildren(task, opts.childLogbook, opts.modelSettings),
    );
  } else if (task.phases.some((p) => p.steps.length > 0)) {
    lines.push("Plan:", formatPlanText(task.phases, task.currentStep));
    const withNotes = task.phases.flatMap((phase, pi) =>
      phase.steps.flatMap((step, si) => (step.notes?.trim() ? [`  ${pi + 1}.${si + 1}: ${step.notes.trim()}`] : [])),
    );
    if (withNotes.length) lines.push("Step notes:", ...withNotes);
  } else if (task.resolution || task.manual) {
    lines.push("Plan: none.");
  } else {
    lines.push("Plan: none yet. Add one with set_plan before moving this out of Backlog.");
  }

  lines.push(...reviewLines(task));

  if (task.links.length) {
    lines.push("", "Links:");
    for (const link of task.links) {
      const wait = link.kind === "pr" ? shownChecksWait(task, link, Date.now()) : null;
      lines.push(`- ${linkText(link, opts.ticketSystems, opts.trustedBots, wait)}`);
    }
  }
  const reminder =
    opts.selfLink && opts.selfLinkHints !== false && !task.manual && task.status !== "done" && !task.archivedAt
      ? opts.selfLink
      : null;
  const missing = missingLinkHints(
    task,
    opts.sessionHarness ?? null,
    opts.ticketSystems,
    opts.autoReview ?? false,
    // The reminder says it all, so Missing links doesn't repeat it.
    opts.selfLinkHints !== false && reminder === null,
  );
  if (missing.length) {
    lines.push("", "Missing links:");
    for (const hint of missing) lines.push(`- ${hint}`);
  }
  if (reminder) {
    lines.push("", "Link your work:");
    for (const line of selfLinkReminder({ task: `"${taskLabel(task)}"`, ...reminder })) lines.push(`- ${line}`);
  }
  const progress = opts.progress
    ? progressHints(task, opts.progress.now, { closing: opts.progress.closing ?? false })
    : [];
  if (progress.length) {
    lines.push("", "Plan progress:");
    for (const hint of progress) lines.push(`- ${hint}`);
  }
  const labels = opts.labelsInUse ? labelHint(task, opts.labelsInUse) : null;
  if (labels) lines.push("", "Missing labels:", `- ${labels}`);
  const model = opts.modelHint ? suggestedModelHint(task) : null;
  if (model) lines.push("", "Missing suggested model:", `- ${model}`);
  const capture = opts.captureHint ? captureStepHint(task) : null;
  if (capture) lines.push("", "Missing screen capture step:", `- ${capture}`);
  const pick = opts.pickHint ? pickStepHint(task) : null;
  if (pick) lines.push("", "Missing step for the user's pick:", `- ${pick}`);
  const sail = opts.sailHint ? sailFlagHint(task) : null;
  if (sail) lines.push("", "Sail flag not set:", `- ${sail}`);
  if (opts.deliveryHint) lines.push("", "Epic delivery not chosen:", `- ${opts.deliveryHint}`);

  const limit = opts.logbook ?? 10;
  if (limit > 0 && task.events.length) {
    const recent = [...task.events].sort((a, b) => b.id - a.id).slice(0, limit);
    lines.push("", `Logbook (newest first, ${recent.length} of ${task.events.length}):`);
    for (const e of recent) lines.push(`- ${eventText(e)}`);
  }
  return lines.join("\n");
}

/**
 * What to tell the user before they say yes to a task that may merge without them; empty for one that doesn't. Into an
 * epic's branch a task merges with no flag (whyNotMerging).
 */
function mergesItself(task: TaskSummary, before = "and"): string {
  const merges = mergesUnasked(task);
  if (merges === "epic") return `, ${before} that its pull request may merge into its epic's branch without them`;
  return merges ? `, ${before} that its pull request may merge without them (it never checks with them)` : "";
}

/** For an app that read its tools before the owner let its machine pass on a yes: it learns of a new one as it connects. */
const NO_TOOL_YET =
  "if you have no approve_task, the user allowed it after you connected: they reconnect you to the board, or say yes on the board themselves";

/** Where the user says yes to a task that needs it. One Sail is on for waits in a list, for one yes to all of them (ADR 0053). */
function whereToApprove(task: TaskSummary): string {
  if (waitsToStart(task)) {
    return (
      'Sail is on for it, which asks them but approves nothing. It is in the list "Start these tasks?" with every other ' +
      "task that waits like it: tell them to open it from the top of Needs attention on the board, on a computer or " +
      "phone, where one click says yes to all of them"
    );
  }
  const how =
    "They do that on the board, by turning Sail on for it, moving it to Planned or starting it, or by telling their connector";
  if (task.sail !== true) {
    return (
      `${how}. If they tell you to have it started, flag it for Sail (update_task sail: "on"): once it is planned too, it ` +
      'waits in the list "Start these tasks?" at the top of Needs attention, where one click says yes'
    );
  }
  if (task.status !== "backlog") return how;
  return (
    `${how}. Sail is on for it, so once it is planned it joins the list "Start these tasks?" at the top of Needs attention, ` +
    "where one click says yes to all that wait"
  );
}

/**
 * Whether the user has approved a task of a cloud board, and where it came from; null on a board without the gate and
 * for what the gate doesn't hold. `canApprove`: the reader may pass on the user's yes, as the connector and agents on a
 * machine the user allowed it for do (ADR 0056).
 */
export function approvalLine(task: TaskSummary, canApprove: boolean): string | null {
  const { gate } = task;
  if (!gate || (!gate.needed && !isGated(task))) return null;
  const from = gate.origin ? `It came from ${originText(gate.origin, "the user")}` : null;
  if (gate.needed) {
    // Rewritten once it was In Progress, with no machine having had it: the yes it has was for another text.
    const before = gate.approval
      ? `It was approved ${approvalText(gate.approval, "the user")}, and rewritten since. `
      : "";
    return (
      `Approval: needed. ${from ? `${from}. ` : ""}${before}Nothing starts on it, and nothing merges its pull request, until the user approves it. ` +
      (canApprove
        ? `Tell them what it is and where it came from${mergesItself(task)}, and record their yes with approve_task(version: "${gate.version}"), which approves it as it is here (${NO_TOOL_YET})`
        : `${whereToApprove(task)}; there is no tool for you to do it, so don't start it another way`)
    );
  }
  if (!gate.approval) return null;
  const at = `${gate.approval.at.slice(0, 16).replace("T", " ")} UTC`;
  const trust = gate.approval.how === "trusted" ? gate.approval.trust : null;
  const machine = gate.approval.by?.name ?? "its machine";
  const cancels = notStartedYet(task.status)
    ? ` Until it starts, a change to its title, description, plan, project, target branch or machine by anyone but the user${trust ? ` or ${machine}` : ""} cancels that`
    : "";
  // What the level leaves to the user (ADR 0046): a Trusted machine's task waits in Backlog for them, or for a yes of
  // theirs that is passed on (ADR 0056).
  const next =
    canApprove && awaitsGo(gate.approval)
      ? ` It still waits for the user's go. When they say yes to it in this conversation${mergesItself(task, "after you told them")}, record it with approve_task(version: "${gate.version}")${task.status === "backlog" ? "; you can move it to Planned after that" : ""} (${NO_TOOL_YET}).`
      : trust?.level === "trusted" && task.status === "backlog"
        ? ` Tasks from ${machine} go to Backlog, and the user moves one to Planned when they want it done; leave it there.`
        : awaitsGo(gate.approval)
          ? " Its pull request isn't merged until the user gives their go, on the board: by turning Sail on for it or starting it."
          : trust
            ? " Sail starts it only once it is flagged: turn Sail on only when the user told you to."
            : "";
  return `Approval: approved ${approvalText(gate.approval, "the user")} (${at}).${from ? ` ${from}.` : ""}${next}${cancels}`;
}

/** Short post-mutation rendering: header, current step and the plan. */
export function renderTaskShort(
  task: TaskDetail,
  project: Project | undefined,
  opts: {
    labelsInUse?: ReadonlyArray<LabelUsage>;
    modelHint?: boolean;
    captureHint?: boolean;
    pickHint?: boolean;
    working?: boolean;
    sailHint?: boolean;
    deliveryHint?: string | null;
    progress?: { now: number; closing?: boolean };
    autoReview?: boolean;
    ticketSystems?: readonly TicketSystem[];
    /** Fix PRs' trusted bots for the task, as get_task passes them, so the PR line reads the same in both. */
    trustedBots?: readonly string[];
    selfLink?: SelfLinkAsk;
    selfLinkHints?: boolean;
    machineLine?: string | null;
    canApprove?: boolean;
  } = {},
): string {
  return renderTaskDetail(task, project, { ...opts, logbook: 0 });
}

const spanText = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

/** A condensed session transcript: a header with the totals, then one page of entries and where the next one starts. */
export function renderTranscript(t: SessionTranscript): string {
  const { stats, page } = t;
  const counts = [
    `${stats.turns} turn${stats.turns === 1 ? "" : "s"}`,
    `${stats.toolCalls} tool call${stats.toolCalls === 1 ? "" : "s"}`,
    `${stats.errors} error${stats.errors === 1 ? "" : "s"}`,
    `${stats.denials} denied`,
    `${stats.retries} retr${stats.retries === 1 ? "y" : "ies"}`,
    `${stats.interruptions} interruption${stats.interruptions === 1 ? "" : "s"}`,
    ...(stats.durationMs !== null ? [spanText(stats.durationMs)] : []),
  ];
  const lines = [
    // The label is free text an agent wrote, so it is redacted like the transcript.
    `Transcript of Claude Code session ${t.sessionId}${t.label ? ` "${redact(t.label)}"` : ""} for #${t.taskNumber}`,
    // The others are described (and redacted) by the reader.
    ...(t.otherSessions?.length
      ? [
          `The newest of ${t.otherSessions.length + 1} linked Claude Code sessions; pass session to read another: ${t.otherSessions.join("; ")}.`,
        ]
      : []),
    counts.join(", "),
  ];
  if (stats.startedAt) lines.push(`From ${stats.startedAt}${stats.endedAt ? ` to ${stats.endedAt}` : ""}`);
  if (page.total === 0) return [...lines, "", "The transcript has no messages."].join("\n");
  if (page.lines.length === 0) {
    const entries = `${page.total} entr${page.total === 1 ? "y" : "ies"}`;
    lines.push(
      "",
      `Offset ${page.offset} is past the end: the transcript has ${entries}, offsets 0 to ${page.total - 1}.`,
    );
    return lines.join("\n");
  }
  const to = page.offset + page.lines.length;
  lines.push(`Entries ${page.offset + 1}-${to} of ${page.total} (offset ${page.offset}):`, "", ...page.lines);
  lines.push("", page.next === null ? "End of transcript." : `More follows: call again with offset: ${page.next}.`);
  return lines.join("\n");
}
