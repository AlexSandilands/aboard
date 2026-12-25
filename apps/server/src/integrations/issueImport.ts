import {
  AGENT_HARNESSES,
  type AgentHarness,
  BRAND,
  IMPORT_SUMMARISE_OPERATION,
  IMPORT_TICKET_OPERATION,
  importJobId,
  MachineImport,
  type MachineOperationSpec,
  mcpRuleOf,
  userMcpServers,
  parseImportSource,
  requestNeeds,
  resolveOperationModel,
  type McpProviderChoice,
  type MilestoneRef,
  type ResolvedModel,
  userMcpProviders,
  type TaskLink,
  type TicketSystem,
} from "@repo/contracts";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { ImportRecord } from "../db/repos/imports.ts";
import { IMPORT_CHILDREN_MAX } from "../services/imports.ts";
import type { ImportResult, Services } from "../services/types.ts";
import type { ImportMachineNeed, ImportMachinePick } from "../fleet/cortex/importMachine.ts";
import type { HostIssue, HostMilestone } from "./git/gitHost.ts";
import { importOutcome, importPrompt, type IssueSource } from "./agents/headlessImport.ts";
import { messageOf, type Logger } from "./util.ts";

/** Runs an import may start before it is given up on; each restart mid-import counts as one. */
export const MAX_IMPORT_ATTEMPTS = 3;
/** Imports running at once. */
const CONCURRENCY = 3;
/** How much of a GitHub issue's body becomes the description when no model is available to summarise it. */
const RAW_BODY_MAX = 4_000;
/**
 * After a restart, how long a ticket's import sent to a machine before waits for that machine to come back, as its job
 * there may still be running: sent elsewhere, a second agent would read it, and the first one's answer would be lost.
 */
export const RESENT_WAIT_MS = 10 * 60_000;

const upperFirst = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** What an import reads of an issue. */
export type IssueDetails = Pick<HostIssue, "title" | "body" | "labels" | "state">;

export interface IssueImporter {
  /** Queues the task's pending import; it runs in the background. */
  start(taskId: string): void;
  /** Queues every pending import, for after a restart. */
  resume(): void;
  /** Queues the pending imports that wait for a machine: one may take them now. */
  retryWaiting(): void;
  /** Resolves when nothing is running or queued. */
  idle(): Promise<void>;
  /**
   * Stops it with the board's integrations: the restart's recheck is cleared and nothing more is queued, as the board's
   * database may be closed next (archived, moved or deleted). Imports already running finish or fail on their own.
   */
  stop(): void;
}

/** The user's machines, as an import's agent runs on one (docs/features/issue-import.md#on-a-machine). */
export interface ImportMachines {
  /** The machine to run it on now, or why none can (fleet/cortex/importMachine.ts). */
  pick(need: ImportMachineNeed): ImportMachinePick;
  /** Runs one of the import operations there, under the task's job id, and returns its result. */
  run<Args extends z.ZodType>(
    machineId: string,
    spec: MachineOperationSpec<Args>,
    args: z.input<Args>,
    jobId: string,
  ): Promise<unknown>;
}

/**
 * Fills in tasks created from a ticket, a GitHub issue or a GitHub milestone: reads the issue, has a small model on one
 * of the user's machines turn it into a title, description and labels, and records the result (or why it failed) on the
 * task's import. A GitHub issue still imports, as its raw title and body, when no machine can run the model. A ticket can
 * only be read by the model, through the user's own MCP server for its system on a machine, and waits for one.
 */
export function createIssueImporter(deps: {
  services: () => Services;
  /** The git host an issue is on (GitHosts' gitHostIssues). */
  issues: {
    getIssue(ref: { host: string; repo: string; number: number }): Promise<IssueDetails>;
    listSubIssues(ref: { host: string; repo: string; number: number }): Promise<string[]>;
    getMilestone(ref: MilestoneRef): Promise<Pick<HostMilestone, "title" | "description">>;
    /** The URLs of the milestone's open issues, without its pull requests. */
    listMilestoneIssues(ref: MilestoneRef): Promise<string[]>;
  };
  machines: ImportMachines;
  log?: Logger;
  now?: () => number;
}): IssueImporter {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let recheck: NodeJS.Timeout | null = null;
  let stopped = false;
  /**
   * The machine a pending import was sent to before the board restarted: it is only ever pending with one recorded
   * then, as a run in this process ends done or failed. `waitFor` while the restart is recent.
   */
  const previousOf = (record: ImportRecord, waits: boolean): ImportMachineNeed["previous"] =>
    record.machineId
      ? { machineId: record.machineId, waitFor: waits && now() - startedAt < RESENT_WAIT_MS }
      : undefined;
  const queue: string[] = [];
  const running = new Set<string>();
  let idleWaiters: Array<() => void> = [];

  const notifyIdle = () => {
    if (running.size > 0 || queue.length > 0) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  };

  const issueLink = (taskId: string): Extract<TaskLink, { kind: "issue" }> | undefined =>
    deps
      .services()
      .tasks.summary(taskId)
      .links.find((l): l is Extract<TaskLink, { kind: "issue" }> => l.kind === "issue");

  const importGithub = async (record: ImportRecord): Promise<ImportResult> => {
    const s = deps.services();
    const source = parseImportSource(record.sourceUrl, s.settings.get().ticketSystems);
    if (source?.kind !== "issue") throw new Error(`${record.sourceUrl} is not a GitHub issue`);
    const issue = await deps.issues.getIssue(source.ref);
    const link = issueLink(record.taskId);
    if (link) s.links.setSnapshot(link.id, { state: issue.state, title: issue.title });
    // An issue with sub-issues is GitHub's epic. Without them (or when they can't be read) it is a plain task. A task
    // already in an epic (an epic's own child) can't become one, since epics don't nest, so it isn't asked.
    const inEpic = s.tasks.summary(record.taskId).parent !== null;
    const subIssues = inEpic
      ? []
      : await deps.issues.listSubIssues(source.ref).catch((error: unknown) => {
          log.warn(`[import] ${record.sourceUrl}: couldn't read its sub-issues: ${messageOf(error)}`);
          return [];
        });
    const epic = subIssues.length > 0 ? { epic: { children: subIssues, total: subIssues.length } } : {};

    return summarise(
      record,
      {
        kind: "issue",
        repo: source.ref.repo,
        number: source.ref.number,
        url: source.url,
        title: issue.title,
        body: issue.body,
        labels: issue.labels,
      },
      epic,
    );
  };

  /**
   * A GitHub milestone becomes an epic, and its open issues its tasks. Unlike an issue's sub-issues, a failed read of
   * its issues fails the import: they are what a milestone is imported for.
   */
  const importMilestone = async (record: ImportRecord): Promise<ImportResult> => {
    const s = deps.services();
    const source = parseImportSource(record.sourceUrl, s.settings.get().ticketSystems);
    if (source?.kind !== "milestone") throw new Error(`${record.sourceUrl} is not a GitHub milestone`);
    const milestone = await deps.issues.getMilestone(source.ref);
    const issues = await deps.issues.listMilestoneIssues(source.ref);
    return summarise(
      record,
      {
        kind: "milestone",
        repo: source.ref.repo,
        number: source.ref.number,
        url: source.url,
        title: milestone.title,
        body: milestone.description,
      },
      { epic: { children: issues.slice(0, IMPORT_CHILDREN_MAX), total: issues.length } },
    );
  };

  /** The import run keeps no session, so its own output is the only record of what it used (token-usage.md). */
  const recordUsage = async (
    taskId: string,
    run: { provider: AgentHarness; model: string | null },
    outcome: Pick<MachineImport, "usage" | "costUsd">,
  ) => {
    await deps.services().usage.recordRun({
      harness: run.provider,
      sessionId: null,
      // Each run its own id: a retry adds to the task's import spend rather than replacing it.
      runId: `import-${taskId}-${randomUUID()}`,
      taskId,
      purpose: "import",
      model: run.model,
      usage: outcome.usage,
      costUsd: outcome.costUsd,
      at: new Date().toISOString(),
    });
  };

  /**
   * Has a model on one of the user's machines turn a GitHub issue or milestone into a title, summary and labels. When
   * it can't run (turned off, no provider, no machine, a failure) the source's own title, body and labels stand, so the
   * import still succeeds.
   */
  const summarise = async (
    record: ImportRecord,
    source: Exclude<IssueSource, { kind: "ticket" }>,
    epic: Pick<ImportResult, "epic">,
  ): Promise<ImportResult> => {
    const s = deps.services();
    const raw = (): ImportResult => ({
      title: source.title,
      description: source.body.trim() ? source.body.trim().slice(0, RAW_BODY_MAX) : null,
      labels: source.kind === "issue" ? source.labels : [],
      ...epic,
    });
    const settings = s.settings.get();
    if (!settings.issueImportEnabled) return raw();
    // Cortex fetched the issue, so the run needs no tools at all.
    const resolved = resolveOperationModel("issueImport", { needs: requestNeeds("githubImport") }, settings);
    if (!resolved.ok) {
      log.warn(`[import] ${record.sourceUrl}: not summarised, using the ${source.kind} as written: ${resolved.reason}`);
      return raw();
    }
    // A provider that keeps the untrusted lockdown only in part (ADR 0022) runs it like any other; the log says so.
    if (resolved.warning) log.warn(`[import] ${record.sourceUrl}: ${resolved.warning}`);
    // A summary never waits: without a machine the issue is kept as written.
    const previous = previousOf(record, false);
    const machine = deps.machines.pick({
      machineId: null,
      providers: [resolved.provider],
      servers: [],
      ...(previous ? { previous } : {}),
    });
    if (machine.machineId === null) {
      log.warn(`[import] ${record.sourceUrl}: not summarised, using the ${source.kind} as written: ${machine.reason}`);
      return raw();
    }
    s.imports.sentTo(record.taskId, machine);
    try {
      const result = MachineImport.parse(
        await deps.machines.run(
          machine.machineId,
          IMPORT_SUMMARISE_OPERATION,
          {
            provider: resolved.provider,
            model: resolved.model,
            effort: resolved.effort ?? null,
            prompt: importPrompt(
              source,
              s.labels.usage().map((l) => l.name),
            ),
          },
          importJobId(record.taskId),
        ),
      );
      await recordUsage(record.taskId, resolved, result);
      const outcome = importOutcome(
        result.answer,
        source.kind,
        result.costUsd,
        AGENT_HARNESSES[resolved.provider].label,
      );
      return { title: outcome.title, description: outcome.description, labels: outcome.labels, ...epic };
    } catch (error) {
      log.warn(
        `[import] ${record.sourceUrl}: summarising on ${machine.name} failed, using the ${source.kind} as written: ${messageOf(error)}`,
      );
      return raw();
    }
  };

  /** What a ticket's import needs before a machine is picked: its system and the providers that may read it. */
  interface TicketPlan {
    key: string;
    url: string;
    system: TicketSystem;
    /** How each runs it, in the order they are tried. */
    options: ResolvedModel[];
  }

  /** The ticket's system and providers, or throws why it can't be imported at all. */
  const ticketPlan = (record: ImportRecord): TicketPlan => {
    const settings = deps.services().settings.get();
    if (!settings.issueImportEnabled) {
      throw new Error("Importing a ticket needs a model, and issue import is turned off in Settings");
    }
    // The system recorded when the task was created, so reordering or editing the others since doesn't move it.
    const recorded = settings.ticketSystems.filter((t) => t.id === record.systemId);
    const systems = record.systemId ? recorded : settings.ticketSystems;
    const source = parseImportSource(record.sourceUrl, systems);
    const system = source?.kind === "ticket" ? systems.find((t) => t.id === source.ref.system) : undefined;
    if (source?.kind !== "ticket" || !system) {
      throw new Error(`${record.sourceUrl} is not a ticket of a configured ticket system`);
    }
    // Only the tools the system lists are allowed: the board doesn't guess which tools read tickets.
    if (system.importTools.length === 0) {
      throw new Error(`Add the tools it may use to ${system.name} in Settings → Source control & issues`);
    }
    // A ticket is read through the user's own MCP servers, on the provider the system picked, else one that has them
    // (ADR 0022), which depends on the machine. The run is held to the system's tools.
    const resolve = (mcpProvider?: McpProviderChoice) =>
      resolveOperationModel("issueImport", { needs: requestNeeds("ticketImport"), mcpProvider }, settings);
    const servers = userMcpServers(system.importTools, BRAND.id).join(", ");
    const tried = system.mcpProvider
      ? [resolve({ provider: system.mcpProvider, where: `set on the ticket system ${system.name}` })]
      : userMcpProviders(settings, requestNeeds("ticketImport")).map((provider) =>
          resolve({ provider, where: `it has ${servers}` }),
        );
    const options = tried.filter((r) => r.ok);
    if (options.length === 0) {
      // Asked without one, it says what is wrong with the setting itself: no provider on, or a model of one that is off.
      const refused = tried.length === 1 ? tried[0]! : resolve();
      throw new Error(refused.ok ? "No provider can read it" : refused.reason);
    }
    return { key: source.ref.key, url: source.url, system, options };
  };

  /** Reads the ticket on `machine`, through its own MCP servers. */
  const importTicket = async (
    record: ImportRecord,
    plan: TicketPlan,
    machine: { machineId: string; name: string; provider: AgentHarness },
  ): Promise<ImportResult> => {
    const s = deps.services();
    const { system } = plan;
    const resolved = plan.options.find((o) => o.provider === machine.provider)!;
    const label = AGENT_HARNESSES[resolved.provider].label;
    const builtIns = system.importTools.filter((rule) => !mcpRuleOf(rule));
    if (resolved.provider !== "claude-code" && builtIns.length > 0) {
      log.warn(
        `[import] ${record.sourceUrl}: ${builtIns.join(", ")} ${builtIns.length === 1 ? "is a Claude Code tool" : "are Claude Code tools"}, so ${label} reads the ticket without ${builtIns.length === 1 ? "it" : "them"}.`,
      );
    }
    s.imports.sentTo(record.taskId, machine);
    let answer: unknown;
    try {
      answer = await deps.machines.run(
        machine.machineId,
        IMPORT_TICKET_OPERATION,
        {
          provider: resolved.provider,
          model: resolved.model,
          effort: resolved.effort ?? null,
          prompt: importPrompt(
            {
              kind: "ticket",
              key: plan.key,
              url: plan.url,
              system: { name: system.name, importInstructions: system.importInstructions },
            },
            s.labels.usage().map((l) => l.name),
          ),
          system: { name: system.name, importTools: system.importTools },
        },
        importJobId(record.taskId),
      );
    } catch (error) {
      throw new Error(`${machine.name}: ${messageOf(error)}`, { cause: error });
    }
    const result = MachineImport.parse(answer);
    await recordUsage(record.taskId, resolved, result);
    const outcome = importOutcome(result.answer, "ticket", result.costUsd, label);
    return {
      title: outcome.title,
      description: outcome.description,
      labels: outcome.labels,
      ...(outcome.epic ? { epic: outcome.epic } : {}),
    };
  };

  const runOne = async (taskId: string): Promise<void> => {
    const s = deps.services();
    const pending = s.imports.get(taskId);
    if (pending?.status !== "pending") return;
    try {
      // A ticket waits for a machine that can read it before the attempt counts: nothing ran.
      const plan = pending.sourceKind === "ticket" ? ticketPlan(pending) : null;
      const previous = previousOf(pending, true);
      const machine = plan
        ? deps.machines.pick({
            machineId: plan.system.importMachine ?? null,
            providers: plan.options.map((o) => o.provider),
            servers: userMcpServers(plan.system.importTools, BRAND.id),
            ...(previous ? { previous } : {}),
          })
        : null;
      if (machine?.machineId === null) {
        if (!machine.waits) {
          throw new Error(`${upperFirst(machine.reason)}: pick another in Settings → Source control & issues`);
        }
        s.imports.wait(taskId, `No machine can read it now: ${machine.reason}.`);
        // Once the restart is no longer recent, any machine may take it, though none connects to say so.
        if (previous?.waitFor && !recheck && !stopped) {
          recheck = setTimeout(
            () => {
              recheck = null;
              // A throw here would be uncaught and take the whole process down, every board with it.
              try {
                api.retryWaiting();
              } catch (error) {
                log.warn(`[import] couldn't look at the imports waiting for a machine: ${messageOf(error)}`);
              }
            },
            Math.max(0, startedAt + RESENT_WAIT_MS - now()),
          );
          recheck.unref?.();
        }
        return;
      }
      // Claimed only now, so a second start for the same task (or one after it finished) does nothing.
      const record = s.imports.claim(taskId);
      if (!record) return;
      if (record.attempts > MAX_IMPORT_ATTEMPTS) {
        throw new Error(`Gave up after ${MAX_IMPORT_ATTEMPTS} attempts; use Retry to try again`);
      }
      const result = await (plan && machine
        ? importTicket(record, plan, machine)
        : record.sourceKind === "milestone"
          ? importMilestone(record)
          : importGithub(record));
      // An epic's children each run their own import, through the same queue.
      for (const child of s.imports.complete(taskId, result).childImports) enqueue(child);
    } catch (error) {
      log.warn(`[import] ${pending.sourceUrl}: ${messageOf(error)}`);
      try {
        s.imports.fail(taskId, messageOf(error));
      } catch {
        // The task was deleted while its import ran; there is nothing left to mark.
      }
    }
  };

  const pump = (): void => {
    while (running.size < CONCURRENCY && queue.length > 0) {
      const taskId = queue.shift()!;
      running.add(taskId);
      void runOne(taskId)
        .catch((error: unknown) => log.warn(`[import] ${taskId}: ${messageOf(error)}`))
        .finally(() => {
          running.delete(taskId);
          pump();
          notifyIdle();
        });
    }
  };

  const enqueue = (taskId: string): void => {
    if (stopped || running.has(taskId) || queue.includes(taskId)) return;
    queue.push(taskId);
    pump();
  };

  const api: IssueImporter = {
    start: enqueue,
    resume() {
      if (stopped) return;
      for (const record of deps.services().imports.pending()) enqueue(record.taskId);
    },
    retryWaiting() {
      if (stopped) return;
      for (const record of deps.services().imports.pending()) if (record.waiting) enqueue(record.taskId);
    },
    stop() {
      stopped = true;
      if (recheck) clearTimeout(recheck);
      recheck = null;
      queue.length = 0;
      notifyIdle();
    },
    idle: () =>
      running.size === 0 && queue.length === 0 ? Promise.resolve() : new Promise((r) => idleWaiters.push(r)),
  };
  return api;
}
