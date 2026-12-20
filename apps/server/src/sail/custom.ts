import {
  awaitsFirstYes,
  taskLabel,
  capHandover,
  CHECK_FAILED_KEY_PREFIX,
  CHECK_NEW_ITEMS_MAX,
  customAgentPrompt,
  customAgentNeeds,
  customAgentShape,
  customAllowedTools,
  customBlockedReason,
  customAgentToolsNote,
  customArmedAt,
  customAutomationKey,
  customTaskMatches,
  customScriptContext,
  describeMissingVariables,
  effectiveVariables,
  missingVariables,
  isUnapproved,
  variablesNamedBy,
  customValues,
  prLinksOf,
  prOfTask,
  describeCustomTrigger,
  describeScriptRun,
  describeShellRun,
  latestDue,
  latestHourlySlot,
  latestMinutesSlot,
  localStamp,
  customShellEnv,
  parseCheckOutput,
  ScheduledAgentAnswer,
  SCHEDULED_AGENT_OUTPUT_SCHEMA,
  type CheckFailure,
  type AutomationVariable,
  type CheckItem,
  type CustomAutomation,
  type CustomScope,
  type CustomTrigger,
  type CustomData,
  type CustomValues,
  type PrChanges,
  type Project,
  type RunMachine,
  type ScheduledAgentRunOutput,
  type TaskSummary,
} from "@repo/contracts";
import { z } from "zod";
import type { RepoUrls } from "../integrations/git/gitRemote.ts";
import { messageOf } from "../integrations/util.ts";
import { InterpreterMissingError, type RunScript } from "../integrations/scriptRunner.ts";
import { SHELL_OUTPUT_TAIL, type RunShell, type ShellResult } from "../integrations/shellCommand.ts";
import type { Services } from "../services/types.ts";
import { SAIL_BACKGROUND_MAX } from "./engine.ts";
import { agentHold, machineAgentHold } from "./limits.ts";
import { RUNNER_DEFAULTS, RUNNER_OPTION_SHAPE, runnerFields } from "./runnerOptions.ts";
import { defineAutomation, type ActionResult, type Automation, type Candidate, type CheckContext } from "./types.ts";

// A custom automation as a catalogue entry (docs/features/sail.md#custom-automations): the trigger is the check,
// the filters narrow it, and the action is an agent through the runners, or a shell command or a script in the project's folder.

const latest = (a: string | undefined, b: string | undefined): string | undefined =>
  !a ? b : !b ? a : Date.parse(b) > Date.parse(a) ? b : a;

// An event at the arming instant counts: the automation was there for it.
// Compared as instants: GitHub's stamps have no milliseconds, the board's do.
const after = (at: string | null | undefined, armedAt: string): boolean =>
  Boolean(at) && Date.parse(at!) >= Date.parse(armedAt);

/** The trigger's candidates on one task, before filters: a dedupe key and what it was about. */
function taskEvents(
  trigger: Exclude<CustomTrigger, { kind: "schedule" }>,
  task: TaskSummary,
  ctx: {
    armedAt: string;
    now: Date;
    from: Map<string, string | null>;
    byId: Map<string, TaskSummary>;
    prChanges: Map<string, PrChanges>;
  },
  services: Services,
): Array<{ key: string; data: CustomData; what: string }> {
  switch (trigger.kind) {
    case "status_change": {
      if (task.status !== trigger.to || !after(task.statusChangedAt, ctx.armedAt)) return [];
      if (trigger.from && ctx.from.get(task.id) !== trigger.from) return [];
      return [{ key: `status:${task.id}:${task.statusChangedAt}`, data: {}, what: `moved to ${trigger.to}` }];
    }
    case "stale": {
      // A state, not an event: a task that was already stuck when the automation was made counts.
      if (task.status !== trigger.status) return [];
      if (Date.parse(task.statusChangedAt) > ctx.now.getTime() - trigger.hours * 3_600_000) return [];
      return [{ key: `stale:${task.id}:${task.statusChangedAt}`, data: {}, what: `stale in ${trigger.status}` }];
    }
    case "blocker_finished": {
      if (task.blockedBy.length === 0 || task.blocked || task.status === "done") return [];
      const blockers = task.blockedBy.map((b) => ctx.byId.get(b.id) ?? services.tasks.summary(b.id));
      const lastDoneAt = blockers
        .map((b) => b.statusChangedAt)
        .sort()
        .at(-1)!;
      if (!after(lastDoneAt, ctx.armedAt)) return [];
      return [{ key: `unblocked:${task.id}:${lastDoneAt}`, data: {}, what: "unblocked" }];
    }
    case "pr_event":
      return prLinksOf(task).flatMap((link) => {
        const snap = link.snapshot;
        // When the board saw the fact begin (nextPrChanges), not the PR's updatedAt, which any comment moves.
        const changes = ctx.prChanges.get(link.id) ?? {};
        const data = { prLinkId: link.id };
        switch (trigger.event) {
          case "linked":
            return after(link.createdAt, ctx.armedAt) ? [{ key: `pr_linked:${link.id}`, data, what: "PR linked" }] : [];
          case "new_head":
            return snap?.headOid && after(changes.newHead, ctx.armedAt)
              ? [{ key: `pr_head:${link.id}:${snap.headOid}`, data, what: "new commits" }]
              : [];
          case "checks_failing":
            return snap?.checks === "failing" && after(changes.checksFailing, ctx.armedAt)
              ? [{ key: `pr_checks:${link.id}:${changes.checksFailing}`, data, what: "checks failing" }]
              : [];
          case "conflict":
            return snap?.mergeable === "conflicting" && after(changes.conflict, ctx.armedAt)
              ? [{ key: `pr_conflict:${link.id}:${changes.conflict}`, data, what: "merge conflict" }]
              : [];
          case "merged":
            return snap?.state === "merged" && after(changes.merged, ctx.armedAt)
              ? [{ key: `pr_merged:${link.id}`, data, what: "PR merged" }]
              : [];
        }
      });
  }
}

const AgentConfig = z.object(RUNNER_OPTION_SHAPE);

/**
 * The board tools an untrusted item's agent is served (its board slice, mcp/runTools.ts): it reads the board, adds
 * notes and asks the user. Nothing that starts, steers or retries other agents' work, merges, or changes a task's
 * status, plan, links or flags: the item often carries text anyone can write.
 */
export const CHECK_ITEM_BOARD_TOOLS = [
  "board_overview",
  "list_projects",
  "list_templates",
  "list_tasks",
  "board_logbook",
  "get_task",
  "epic_overview",
  "get_handoff_prompt",
  "add_note",
  "request_attention",
] as const;

/** Where a check script's last run in a project stands. */
type CheckState =
  | { kind: "running" }
  | { kind: "done"; items: CheckItem[]; dropped: number }
  | { kind: "failed"; failure: CheckFailure };

interface CheckRun {
  /** The schedule slot it ran for, as a local stamp. */
  slot: string;
  /** The automation's `updatedAt` when it ran: an edit runs the check again. */
  version: string;
  state: CheckState;
  /** Whether a pass has had what it printed: a run that ends after its slot is still acted on once. */
  offered: boolean;
  /** The slot it ended in, by the engine's clock; null while it runs. How stale unread output is goes by this. */
  finishedSlot: string | null;
}

/**
 * Each custom automation's check script runs, by `<automation id>:<project id>`: the latest per project. Kept in memory
 * between passes (the catalogue entries are rebuilt every pass), so a restart forgets it and runs a slot's check once
 * more; the items' dedupe keys keep that from starting anything twice.
 */
export type CheckRuns = Map<string, CheckRun>;

export const createCheckRuns = (): CheckRuns => new Map();

/**
 * The start of a scheduled run's key: `schedule:<project id>:<its slot, as an instant>`. Not the local time, which a
 * change of time zone gives to another slot (ADR 0044). Keys from before, by local time, are still guarded by the last
 * run's time (`lastSlotRunAt`).
 */
const SCHEDULE_KEY_PREFIX = "schedule:";

export interface CustomAutomationDeps {
  runShell: RunShell;
  runScript: RunScript;
  checkRuns: CheckRuns;
  /** Each project folder's repository URL, cached. */
  repoUrl: RepoUrls;
  /** A connected machine's folder for a project, as it last said: what a run sent to it is told of. */
  folderOn?: (machineId: string, projectId: string) => string | null;
  /**
   * A cloud server's: the machine a scheduled automation's check script runs on in a project now, named or picked on
   * Any machine (ADR 0044); null while none can take it, so the check waits. Unset, it runs here.
   */
  checkOn?: (automation: string, projectId: string, needsAgent: boolean) => RunMachine | null;
  /** The board's variables, which a project's own override. */
  boardVariables: () => readonly AutomationVariable[];
}

/** The catalogue entry for a custom automation. */
export function customAutomation(custom: CustomAutomation, deps: CustomAutomationDeps): Automation {
  const { trigger, filters, action } = custom;
  const isAgent = action.kind === "agent";

  // Where it runs is its switches: the engine hands the check only the projects they reach.
  const inScope = (ctx: CheckContext<Record<string, unknown>>) => ctx.projects;

  // The variables the action names: a project with no value for one of them gets no run.
  const named = variablesNamedBy(action);
  const varsOf = (project: Project) => effectiveVariables(deps.boardVariables(), project);
  const lacking = (project: Project): string[] => (named.length > 0 ? missingVariables(action, varsOf(project)) : []);
  const scopeOf = async (project: Project | null): Promise<CustomScope> =>
    project
      ? {
          vars: varsOf(project),
          // In the cloud a project has no folder to read it from, only its address.
          repoUrl:
            !project.workspaceRoot && project.repository
              ? `https://${project.repository}`
              : await deps.repoUrl(project.workspaceRoot),
        }
      : {};

  const preview = (values: CustomValues, task: TaskSummary | null, services: Services, handover?: string | null) => {
    if (action.kind === "shell") return describeShellRun(action.command, values);
    if (action.kind === "script") return describeScriptRun(action, values);
    const prompt = customAgentPrompt(
      custom,
      values,
      task,
      task ? services.tasks.detail(task.id).description : null,
      handover,
    );
    const tools = customAgentToolsNote(action);
    return tools ? `${prompt}\n\n${tools}` : prompt;
  };

  /** What the project's last run of this scheduled agent left for the next one. */
  const handoverIn = (services: Services, projectId: string) =>
    services.sail.lastHandover(customAutomationKey(custom.id), projectId);

  /**
   * The slot of the latest run for one of its schedule's slots in the project, in ms; 0 for none. Retried ones aside.
   * Its slot, not when it was recorded: a run held past the next slot's start (by quiet hours, say) doesn't take that
   * slot too. A key from before, by local time, gives no instant, so when it was recorded stands in.
   */
  const lastSlotRunAt = (services: Services, projectId: string, dryRun: boolean): number => {
    const prefix = `${SCHEDULE_KEY_PREFIX}${projectId}:`;
    const last = services.sail
      .automationRunsForProject(customAutomationKey(custom.id), projectId, 20)
      .find((run) => run.dryRun === dryRun && run.dedupeKey.startsWith(prefix));
    if (!last) return 0;
    const slot = last.dedupeKey.slice(prefix.length);
    return slot.endsWith("Z") ? Date.parse(slot) : Date.parse(last.createdAt);
  };

  // A required tool slot nobody filled: the agent would start without what it needs.
  const blocked = customBlockedReason(action, awaitsFirstYes(custom));
  const tools = customAllowedTools(action);
  // Its runs' entry in REQUEST_SHAPES, the one its form's provider check reads too (customAgentNeeds).
  const shape = action.kind === "agent" ? customAgentShape(trigger.kind, action) : undefined;
  const automationKey = customAutomationKey(custom.id);
  const checkScript = action.kind === "agent" ? action.check : null;

  /** Runs the check script and reads what it printed. Never throws: a failure is a state of its own. */
  const runCheck = async (project: Project, values: CustomValues, on: RunMachine | null): Promise<CheckState> => {
    const failed = (
      what: string,
      error: string,
      ran?: { output: string; stderr: string; exitCode: number | null },
    ): CheckState => ({
      kind: "failed",
      failure: {
        summary: `The check of "${custom.name}" in ${project.title} ${what}`,
        error,
        // What it said went wrong is on stderr; the interleaved tail can be all items printed before it failed.
        output: ran?.stderr.trim() ? ran.stderr.slice(-SHELL_OUTPUT_TAIL) : ran?.output || null,
        exitCode: ran?.exitCode ?? null,
      },
    });
    if (!checkScript) return { kind: "done", items: [], dropped: 0 };
    if (!project.workspaceRoot && !on) {
      return failed("couldn't start", `${project.title} has no workspace folder to run the check in`);
    }
    try {
      const ran = await deps.runScript({
        language: checkScript.language,
        body: checkScript.body,
        cwd: project.workspaceRoot ?? "",
        // In the cloud it runs in the machine's checkout, as that machine's user.
        ...(on ? { sentTo: { machineId: on.id, projectId: project.id } } : {}),
        env: customShellEnv(values),
        context: customScriptContext(values),
        timeoutMs: checkScript.timeoutSeconds * 1000,
      });
      if (ran.timedOut) {
        return failed(
          "timed out",
          `The check didn't finish within ${checkScript.timeoutSeconds} seconds and was stopped`,
          ran,
        );
      }
      if (ran.exitCode !== 0) {
        const code = ran.exitCode ?? "a signal";
        return failed(`exited with ${code}`, `The check exited with ${code}`, ran);
      }
      if (ran.stdoutTruncated) return failed("printed too much", "The check printed more than the board reads", ran);
      const parsed = parseCheckOutput(ran.stdout);
      if (!parsed.ok) return failed("printed something that isn't an item", parsed.error, ran);
      return { kind: "done", items: parsed.items, dropped: parsed.dropped };
    } catch (error) {
      const message = error instanceof InterpreterMissingError ? error.message : messageOf(error);
      return failed("couldn't start", `The check couldn't run: ${message}`);
    }
  };

  /**
   * A check automation's candidates in one project for the slot: none while its check script runs (started here, in
   * the background, so the pass never waits on it), then one per new item it printed, or one failed run. The script
   * runs once per slot; held items are taken from what it printed by a later pass in the same slot.
   */
  const checkCandidates = (
    ctx: CheckContext<Record<string, unknown>>,
    project: Project,
    scope: CustomScope,
    stamp: string,
    /** The slot before `stamp`: output of a check that ended in it is still acted on, but nothing older. */
    previousStamp: string | null,
    /** The stamp of the slot `at` falls in, or null. */
    slotStampAt: (at: Date) => string | null,
    /** Nothing runs for real in the project (Preview, or Preview everything): the script still does. */
    dryRun: boolean,
  ): Candidate[] => {
    const { services, engine, now } = ctx;
    const runKey = `${custom.id}:${project.id}`;
    // The version is in the key, so an edit runs a failed check again within the slot.
    const failedKey = (slot: string) => `${CHECK_FAILED_KEY_PREFIX}${project.id}:${slot}:${custom.updatedAt}`;
    const last = deps.checkRuns.get(runKey);
    // One at a time: a check that outlasts its interval is waited for, not started again beside itself.
    if (last?.state.kind === "running") return [];
    const current =
      last &&
      last.version === custom.updatedAt &&
      (last.slot === stamp ||
        (!last.offered && last.finishedSlot !== null && [stamp, previousStamp].includes(last.finishedSlot)))
        ? last
        : null;
    if (!current) {
      // Its failure this slot is already recorded (the run's act forgot it, or a restart did): run again only once
      // that run is retried, which retires its key.
      if (services.sail.hasRun(automationKey, failedKey(stamp), dryRun)) return [];
      // In the cloud it runs on a machine: none can take it now, so the slot waits, as an agent's run would.
      // Picked as its items' agents would be (a live check starts them), so Any machine passes over one held back.
      const on = deps.checkOn ? deps.checkOn(automationKey, project.id, !dryRun) : null;
      if (deps.checkOn && !on) return [];
      // No agent could start now, so the items would only wait: run the script once one can. A dry run starts none.
      // Its items' agents run where the check does, so that machine's quiet hours and caps decide, as for its runs.
      if (!dryRun && (on ? machineAgentHold(services, on.id, now) : agentHold(services, engine, now))) return [];
      // Scripts aren't agent runs, so the agent caps don't bound them: this does, across automations and projects.
      const running = [...deps.checkRuns.values()].filter((r) => r.state.kind === "running").length;
      if (running >= SAIL_BACKGROUND_MAX) return [];
      const there = on ? { ...project, workspaceRoot: deps.folderOn?.(on.id, project.id) ?? null } : project;
      const run: CheckRun = {
        slot: stamp,
        version: custom.updatedAt,
        state: { kind: "running" },
        offered: false,
        finishedSlot: null,
      };
      deps.checkRuns.set(runKey, run);
      void runCheck(project, customValues(custom, there, null, {}, scope), on).then((state) => {
        run.state = state;
        // When it ended, not when it began: a check that runs for several intervals is still acted on.
        run.finishedSlot = slotStampAt(ctx.clock?.() ?? new Date());
        return ctx.wake?.();
      });
      return [];
    }
    current.offered = true;
    const { state } = current;
    if (state.kind === "running") return [];
    if (state.kind === "failed") {
      const { failure } = state;
      return [
        {
          dedupeKey: failedKey(current.slot),
          summary: `run the check of "${custom.name}" in ${project.title}`,
          projectId: project.id,
          startsNoAgent: true,
          data: { checkFailure: failure } satisfies CustomData,
          preview: [failure.summary, failure.error, failure.output].filter(Boolean).join("\n\n"),
        },
      ];
    }
    const printed = state.items.length + state.dropped;
    const fresh = state.items
      .map((item) => ({ item, dedupeKey: `check:${project.id}:${item.key}` }))
      .filter(({ dedupeKey }) => !services.sail.hasRun(automationKey, dedupeKey, dryRun))
      .slice(0, CHECK_NEW_ITEMS_MAX);
    return fresh.map(({ item, dedupeKey }): Candidate => {
      const data = { item } satisfies CustomData;
      return {
        dedupeKey,
        summary: `start an agent for ${item.key} in ${project.title}`,
        projectId: project.id,
        data,
        ...(dryRun
          ? {
              preview: `The check script really ran (Preview still runs it) and printed ${printed} item${printed === 1 ? "" : "s"}${
                state.dropped > 0 ? `, of which ${state.dropped} past the limit were dropped` : ""
              }. This one's agent would start with:\n\n${preview(customValues(custom, project, null, data, scope), null, services)}`,
            }
          : {}),
      };
    });
  };

  const check = async (ctx: CheckContext<Record<string, unknown>>): Promise<Candidate[]> => {
    if (blocked) return [];
    // A project missing a variable the action names gets no run; a dry run says so, once per project and names.
    const needs: Candidate[] = [];
    const scoped = inScope(ctx).filter(({ project, dryRun }) => {
      const missing = lacking(project);
      if (missing.length === 0) return true;
      if (dryRun) {
        const list = missing.map((name) => `\`${name}\``).join(", ");
        needs.push({
          dedupeKey: `needs:${project.id}:${missing.join(",")}`,
          summary: `skip "${custom.name}" in ${project.title}: needs ${list}`,
          projectId: project.id,
          startsNoAgent: true,
          preview: `Needs ${list} in ${project.title}: it runs there once ${missing.length === 1 ? "it has" : "they have"} a value, set in Settings → Sail → Limits & safety → Variables, for this project or board-wide.`,
        });
      }
      return false;
    });
    const scopes = new Map(
      await Promise.all(scoped.map(async ({ project }) => [project.id, await scopeOf(project)] as const)),
    );
    return [...needs, ...candidatesIn(ctx, scoped, scopes)];
  };

  /** The trigger's candidates in the projects that have every variable the action names. */
  const candidatesIn = (
    ctx: CheckContext<Record<string, unknown>>,
    scoped: CheckContext<Record<string, unknown>>["projects"],
    scopes: Map<string, CustomScope>,
  ): Candidate[] => {
    const { services, now } = ctx;
    if (trigger.kind === "schedule") {
      const s = trigger.schedule;
      // One at a time per project: a run that outlasts the interval holds the next slot back (it isn't recorded), and
      // the latest slot then runs once it ends. The runs in flight are asked for directly, not found in the history.
      const busy = new Set(
        isAgent && !checkScript
          ? services.sail
              .status()
              // A machine's run holds its own slots, by its own limits, not the board's.
              .active.filter((r) => r.automation === customAutomationKey(custom.id) && !r.machine)
              .map((r) => r.projectId)
          : [],
      );
      return scoped.flatMap(({ project, dryRun }): Candidate[] => {
        const armedAt = customArmedAt(custom, { projectId: project.id });
        const slotAt = (at: Date) =>
          s.kind === "hourly"
            ? latestHourlySlot(s.everyHours, at)
            : s.kind === "minutes"
              ? latestMinutesSlot(s.everyMinutes, at)
              : latestDue(s, at, localStamp(new Date(armedAt)));
        const slot = slotAt(now);
        if (!slot || slot.getTime() <= Date.parse(armedAt)) return [];
        // A slot at or before the last run here is done, whatever its local time says: after a change of the board's
        // time zone, or from a machine that ran it by its own clock before ADR 0044, it never runs again.
        if (!checkScript && slot.getTime() <= lastSlotRunAt(services, project.id, dryRun)) return [];
        const stamp = localStamp(slot);
        // Each item gets an agent of its own, so one going doesn't hold back the next slot.
        if (checkScript) {
          const previous = slotAt(new Date(slot.getTime() - 1));
          return checkCandidates(
            ctx,
            project,
            scopes.get(project.id) ?? {},
            stamp,
            previous ? localStamp(previous) : null,
            (at) => {
              const due = slotAt(at);
              return due ? localStamp(due) : null;
            },
            dryRun,
          );
        }
        if (busy.has(project.id)) return [];
        return [
          {
            dedupeKey: `${SCHEDULE_KEY_PREFIX}${project.id}:${slot.toISOString()}`,
            summary: `run "${custom.name}" in ${project.title} (${stamp.replace("T", " ").slice(0, 16)})`,
            projectId: project.id,
            data: {} satisfies CustomData,
            preview: preview(
              customValues(custom, project, null, {}, scopes.get(project.id)),
              null,
              services,
              isAgent ? handoverIn(services, project.id) : null,
            ),
          },
        ];
      });
    }
    // The same for every project, so read once per pass.
    const ownEpics = services.sail.epicsWithOwnSetting({ key: customAutomationKey(custom.id) });
    const self = services.sail.automations().find((a) => a.key === customAutomationKey(custom.id));
    return scoped.flatMap(({ project, dryRun }) => {
      // Whether a task's run would be a dry run: its own epic's setting when it has one, else the project's (which may
      // be in Preview while a live epic makes the project as a whole not dry).
      const projectPreview = ctx.engine.dryRun || (self ? services.sail.resolve(self, project.id).preview : dryRun);
      const dryFor = (task: TaskSummary): boolean =>
        ctx.engine.dryRun ||
        (task.parent && ownEpics.has(task.parent.id) && self
          ? services.sail.resolve(self, project.id, task.parent.id).preview
          : projectPreview);
      const tasks = services.tasks.summaries({ projectId: project.id });
      const byId = new Map(tasks.map((t) => [t.id, t]));
      // An agent on an unapproved task would read and act on what nobody vouched for; the event waits for the approval.
      const eligible = tasks.filter(
        (task) => customTaskMatches(filters, task, ownEpics) && !(isAgent && isUnapproved(task)),
      );
      const scopeChanged = services.customAutomations.scopeChangedAt([
        ...eligible.map((t) => t.id),
        ...new Set(eligible.flatMap((t) => (t.parent ? [t.parent.id] : []))),
      ]);
      const prChanges =
        trigger.kind === "pr_event"
          ? services.links.prChanges(eligible.flatMap((t) => prLinksOf(t).map((l) => l.id)))
          : new Map<string, PrChanges>();
      const from =
        trigger.kind === "status_change" && trigger.from
          ? services.customAutomations.statusFrom(eligible.filter((t) => t.status === trigger.to).map((t) => t.id))
          : new Map<string, string | null>();
      return eligible.flatMap((task) =>
        taskEvents(
          trigger,
          task,
          {
            armedAt: customArmedAt(custom, {
              projectId: project.id,
              epicId: task.parent?.id,
              epicOwnSetting: Boolean(task.parent && ownEpics.has(task.parent.id)),
              joinedAt: latest(scopeChanged.get(task.id), task.parent ? scopeChanged.get(task.parent.id) : undefined),
            }),
            now,
            from,
            byId,
            prChanges,
          },
          services,
        ).map(({ key, data, what }): Candidate => {
          // Only build the preview (it reads the task's detail) for candidates the engine hasn't seen yet.
          const dry = dryFor(task);
          const fresh = !services.sail.hasRun(customAutomationKey(custom.id), key, dry);
          return {
            dedupeKey: key,
            summary: `${isAgent ? "start an agent on" : `run "${custom.name}" for`} ${taskLabel(task)} (${what})`,
            taskId: task.id,
            data,
            ...(fresh && dry
              ? { preview: preview(customValues(custom, project, task, data, scopes.get(project.id)), task, services) }
              : {}),
          };
        }),
      );
    });
  };

  return defineAutomation({
    key: customAutomationKey(custom.id),
    title: custom.name,
    description: `${describeCustomTrigger(trigger)}: ${isAgent ? "start an agent" : action.kind === "script" ? "run a script" : "run a shell command"}.`,
    needsAgent: isAgent,
    background: !isAgent,
    // An agent action does nothing with its agent's answer but record it.
    ...(isAgent ? { afterRestart: "finish" as const } : {}),
    // A schedule has no task, so an epic has nothing to switch.
    epicScope: trigger.kind !== "schedule",
    blocked,
    ...(named.length > 0
      ? {
          needs: (projects: readonly Project[]) =>
            describeMissingVariables(projects.map((project) => ({ project: project.title, names: lacking(project) }))),
        }
      : {}),
    schema: isAgent ? AgentConfig : z.object({}),
    fields: isAgent
      ? runnerFields(
          trigger.kind === "schedule" ? "customDetached" : "customTask",
          action.kind === "agent" ? customAgentNeeds(trigger.kind, action) : [],
        )
      : [],
    defaults: isAgent ? RUNNER_DEFAULTS : {},
    check,
    async act(candidate, ctx): Promise<ActionResult> {
      const { services } = ctx;
      const data = (candidate.data ?? {}) as CustomData;
      const task = candidate.taskId ? services.tasks.summary(candidate.taskId) : null;
      const projectId = task?.projectId ?? candidate.projectId;
      const project = projectId ? services.projects.get(projectId) : null;
      // Sent to a machine for a task none holds, or for a task a machine holds: it runs in that machine's folder for
      // the project, which is what its values name.
      const { sentTo } = ctx.run;
      const runsOn = sentTo?.id ?? task?.hold?.machineId ?? null;
      const there =
        runsOn && project ? { ...project, workspaceRoot: deps.folderOn?.(runsOn, project.id) ?? null } : project;
      const values = customValues(custom, there, task, data, await scopeOf(project));

      if (action.kind === "agent") {
        if (data.checkFailure) {
          // Recorded now, so the slot's failure needn't be kept in memory too: hasRun stops the check running again.
          const runKey = `${custom.id}:${project?.id}`;
          if (deps.checkRuns.get(runKey)?.state.kind === "failed") deps.checkRuns.delete(runKey);
          const failure = data.checkFailure;
          return {
            status: "failed",
            summary: failure.summary,
            error: failure.error,
            detail: failure.output,
            exitCode: failure.exitCode,
          };
        }
        if (data.item) {
          const where = project?.title ?? "the board";
          const result = await ctx.runner.start({
            run: ctx.run,
            label: `${custom.name} · ${data.item.key}`,
            prompt: customAgentPrompt(custom, values, null, null),
            operation: "customDetached",
            shape,
            modelChoice: action.model,
            ...(action.mcpProvider ? { mcpProvider: action.mcpProvider } : {}),
            options: { ...ctx.config, runner: "headless" },
            repo: project?.workspaceRoot ?? null,
            ...(action.skill ? { skill: action.skill } : {}),
            // An item often carries text anyone can write: read-only and locked down, served only a few board tools.
            ...(action.untrustedItems
              ? {
                  access: "read-only",
                  untrustedInput: true,
                  runTools: {
                    board: { tools: CHECK_ITEM_BOARD_TOOLS, projectId: project?.id ?? null, actor: ctx.actor },
                  },
                }
              : tools.length > 0
                ? { tools }
                : {}),
          });
          const { result: _final, output: _output, ...patch } = result;
          return { ...patch, summary: `Started an agent for ${data.item.key} in ${where}` };
        }
        if (!task) {
          // A schedule: no task, so the runner starts it headless in an empty temp folder (never the project's own
          // checkout, which the board may be running from, so T3 Code is no option); `repo` gives it the push guard.
          const where = project?.title ?? "the board";
          const result = await ctx.runner.start({
            run: ctx.run,
            label: `${custom.name} · ${where}`,
            prompt: customAgentPrompt(custom, values, null, null, project ? handoverIn(services, project.id) : null),
            operation: "customDetached",
            shape,
            modelChoice: action.model,
            ...(action.mcpProvider ? { mcpProvider: action.mcpProvider } : {}),
            options: { ...ctx.config, runner: "headless" },
            ...(tools.length > 0 ? { tools } : {}),
            ...(action.skill ? { skill: action.skill } : {}),
            repo: project?.workspaceRoot ?? null,
            // Its answer is the handover the next run of this agent in this project gets.
            outputSchema: SCHEDULED_AGENT_OUTPUT_SCHEMA,
          });
          const { result: _final, output, ...patch } = result;
          // The runner already fails a run with no structured answer, so this only guards a shape it let through: no
          // handover is kept then, and the next run gets the one before.
          const answer = ScheduledAgentAnswer.safeParse(output);
          return {
            ...patch,
            summary: `Started an agent for "${custom.name}" in ${where}`,
            ...(answer.success
              ? {
                  output: {
                    kind: "scheduled_agent",
                    summary: answer.data.summary.trim(),
                    handover: capHandover(answer.data.handover),
                  } satisfies ScheduledAgentRunOutput,
                }
              : {}),
          };
        }
        if (isUnapproved(task)) {
          return { status: "skipped", release: true, summary: `Skipped ${taskLabel(task)}: it needs approval` };
        }
        const prompt = customAgentPrompt(custom, values, task, services.tasks.detail(task.id).description);
        const branch = action.onPrBranch ? (prOfTask(task, data.prLinkId)?.snapshot?.headRef ?? null) : null;
        const result = await ctx.runner.start({
          run: ctx.run,
          label: custom.name,
          prompt,
          operation: "customTask",
          shape,
          ...(action.skill ? { skill: action.skill } : {}),
          // The action's model is its author's choice, so a task label doesn't override it; the Model setting does.
          modelChoice: action.model,
          ...(action.mcpProvider ? { mcpProvider: action.mcpProvider } : {}),
          // Extra tools make the run headless: a T3 thread can't be given them. So it runs headless whatever the runner
          // says, or a board default of T3 Code would fail every such automation. The push and merge deny rules still
          // apply.
          options: tools.length > 0 ? { ...ctx.config, runner: "headless" } : ctx.config,
          ...(tools.length > 0 ? { tools } : {}),
          ...(branch ? { workspace: { branch } } : {}),
        });
        const { result: _final, output: _output, ...patch } = result;
        return { ...patch, summary: `Started an agent on ${taskLabel(task)} for "${custom.name}"` };
      }

      // What runs on a machine runs in the folder that machine has, which it says when it has none.
      const elsewhere = sentTo ?? task?.hold ?? null;
      if (!project || (!project.workspaceRoot && !elsewhere)) {
        throw new Error(`${project?.title ?? "The project"} has no workspace folder to run "${custom.name}" in`);
      }
      // A script's interpreter may be missing: that fails the run with a plain message, like a command that fails.
      const noun = action.kind === "script" ? "script" : "command";
      // A task a connected machine holds runs there, as that machine's user: the run says so.
      const on = sentTo ? ` on ${sentTo.name}` : task?.hold ? ` on ${task.hold.machineName}` : "";
      const where = task ? ` for ${taskLabel(task)}${on}` : ` in ${project.title}`;
      const failed = (summary: string, error: string, base: { detail: string | null; exitCode: number | null }) => ({
        ...base,
        status: "failed" as const,
        summary: `"${custom.name}"${where} ${summary}`,
        error,
        needsAttention: task !== null,
      });
      const runsIn = {
        cwd: project.workspaceRoot ?? "",
        taskId: task?.id ?? null,
        ...(sentTo ? { sentTo: { machineId: sentTo.id, projectId: project.id } } : {}),
        // Sent to a machine and tried again while it is away: not once the automation is off, paused or in Preview.
        ...(ctx.stillWanted ? { stillWanted: ctx.stillWanted } : {}),
      };
      let ran: Pick<ShellResult, "exitCode" | "output" | "timedOut">;
      try {
        ran =
          action.kind === "script"
            ? await deps.runScript({
                language: action.language,
                body: action.body,
                ...runsIn,
                env: customShellEnv(values),
                context: customScriptContext(values),
                timeoutMs: action.timeoutSeconds * 1000,
              })
            : await deps.runShell({
                command: action.command,
                ...runsIn,
                env: customShellEnv(values),
                timeoutMs: action.timeoutSeconds * 1000,
              });
      } catch (error) {
        if (error instanceof InterpreterMissingError) {
          return failed("couldn't start", `The script couldn't run: ${error.message}`, {
            detail: null,
            exitCode: null,
          });
        }
        throw error;
      }
      const base = { detail: ran.output || null, exitCode: ran.exitCode };
      if (ran.timedOut) {
        return failed(
          "timed out",
          `The ${noun} didn't finish within ${action.timeoutSeconds} seconds and was stopped`,
          base,
        );
      }
      if (ran.exitCode !== 0) {
        const code = ran.exitCode ?? "a signal";
        return failed(`exited with ${code}`, `The ${noun} exited with ${code}`, base);
      }
      return { ...base, summary: `Ran "${custom.name}"${where}` };
    },
  });
}
