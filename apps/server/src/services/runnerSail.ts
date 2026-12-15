import {
  BOARD_HISTORY,
  CustomAutomation,
  isRetried,
  MachineSailConfig,
  RETRIED_PREFIX,
  type MachineRepoPrs,
  type SailRun,
  type SailSetting,
  type CopiedProject,
  type MachineSailAck,
} from "@repo/contracts";
import { SAIL_ENGINE_KEY, SAIL_MACHINE_TOTALS_KEY, SAIL_PAUSED_KEY } from "./sailKeys.ts";
import { GATED_STATE } from "../db/repos/index.ts";
import type { Core } from "./core.ts";
import { swapId } from "./workingCopies.ts";

// A runner's side of Sail on the machine (docs/features/fleet.md#sail-on-the-machine): the board
// sends what its Sail is, and the runner takes it as its own, so the same engine runs here over the tasks it
// holds, by the board's switches and automations, with this machine's limits. Kept as sent, so a project adopted
// later (a hand-over) gets its switches then.

/** Where the config last sent is kept, in `runner_state`. */
const STATE_KEY = "sail";
/** Why an automation is paused here, when the board paused it. */
const PAUSED_ON_BOARD = "Paused on the board after failing in a row";

export interface RunnerSailService {
  /**
   * Takes the board's Sail as this runner's own: switches and config under this runner's ids for the board's
   * projects, the engine settings, the custom automations, Pause Sail and where automations paused themselves.
   * Answers with the revision taken, and the projects a pinned automation needs that this runner hasn't cloned.
   */
  apply(config: MachineSailConfig): MachineSailAck & { missing: CopiedProject[] };
  /** Applies the config last sent again: a project adopted since gets its switches. Nothing when none was sent. */
  reapply(): void;
  /**
   * Whether an automation's work without a task in one of this runner's projects is this machine's, by the list a
   * cloud server gave it (ADR 0032). Null for a board on a computer, which gives none: pins decide there.
   */
  ownsWork(automation: string, projectId: string): boolean | null;
  /** The PRs the board's tasks work on in one of this runner's projects, those of tasks held elsewhere included. */
  linkedPrs(projectId: string): MachineRepoPrs["linked"];
  /** The revision last taken; null when the board never sent one. */
  revision(): string | null;
}

export function createRunnerSailService(
  core: Core,
  deps: {
    /** Logs one of this runner's own runs for the board, as the sail service does when it writes one. */
    logRun?: (run: SailRun) => void;
  } = {},
): RunnerSailService {
  const { repos } = core;

  /** This runner's project for one of the board's ids; null when it has none. */
  const projectFor = (boardId: string): string | null =>
    repos.workingCopies.projectFor(boardId, null)?.projectId ?? null;

  /** The work this machine was given, as `automation\nproject` by this runner's ids; null when the board gives none. */
  let given: ReadonlySet<string> | null | undefined;
  const workOf = (config: MachineSailConfig | null): ReadonlySet<string> | null =>
    config?.work
      ? new Set(
          config.work.flatMap((work) => {
            const projectId = projectFor(work.projectId);
            return projectId ? [`${work.automation}\n${projectId}`] : [];
          }),
        )
      : null;

  const write = (config: MachineSailConfig): CopiedProject[] => {
    core.write((fx) => {
      // Switches: the board's, by this runner's project ids. A project this runner doesn't have has no tasks here.
      const wanted: SailSetting[] = config.settings.flatMap((setting) => {
        if (setting.scopeKind !== "project") return [setting];
        const projectId = setting.scopeId ? projectFor(setting.scopeId) : null;
        return projectId ? [{ ...setting, scopeId: projectId }] : [];
      });
      const key = (s: Pick<SailSetting, "scopeKind" | "scopeId" | "automation">) =>
        `${s.scopeKind}:${s.scopeId ?? ""}:${s.automation}`;
      const keep = new Set(wanted.map(key));
      for (const own of repos.sailSettings.all()) {
        if (!keep.has(key(own))) repos.sailSettings.delete(own.scopeKind, own.scopeId, own.automation);
      }
      for (const setting of wanted) repos.sailSettings.upsert(setting);

      repos.settings.set(SAIL_ENGINE_KEY, config.engine);
      if (config.machineTotals) repos.settings.set(SAIL_MACHINE_TOTALS_KEY, config.machineTotals);
      else repos.settings.delete(SAIL_MACHINE_TOTALS_KEY);
      repos.settings.set(SAIL_PAUSED_KEY, config.paused);

      // Custom automations under the board's ids. One a newer board shaped differently is left out until updated.
      const custom = config.custom.flatMap((sent) => {
        const parsed = CustomAutomation.safeParse(sent);
        if (!parsed.success) return [];
        const armedProjects = Object.fromEntries(
          Object.entries(parsed.data.armedProjects).flatMap(([scope, at]) => {
            // An epic's key is its id, the same on both sides; a project's is the board's id.
            if (scope.startsWith("epic:")) return [[scope, at]];
            const projectId = projectFor(scope);
            return projectId ? [[projectId, at]] : [];
          }),
        );
        return [
          {
            ...parsed.data,
            armedProjects,
            machineId: parsed.data.machineId ?? null,
          },
        ];
      });
      const sentIds = new Set(custom.map((c) => c.id));
      // Gone first, so a name freed by one and taken by another doesn't clash.
      for (const own of repos.sailCustom.all()) if (!sentIds.has(own.id)) repos.sailCustom.delete(own.id);
      for (const automation of custom) {
        if (repos.sailCustom.get(automation.id)) repos.sailCustom.update(automation);
        else {
          const clash = repos.sailCustom.byName(automation.name);
          if (clash) repos.sailCustom.delete(clash.id);
          repos.sailCustom.insert(automation);
        }
      }

      // Paused where the board says, and only there.
      const paused = new Set(
        config.autoPaused.flatMap((p) => {
          const projectId = projectFor(p.projectId);
          return projectId ? [`${p.automation}\n${projectId}`] : [];
        }),
      );
      const at = core.now().toISOString();
      for (const own of repos.sailAutoPauses.paused()) {
        if (!paused.has(`${own.automation}\n${own.projectId}`)) {
          repos.sailAutoPauses.resume(own.automation, own.projectId, at);
        }
      }
      for (const entry of paused) {
        const [automation, projectId] = entry.split("\n") as [string, string];
        if (!repos.sailAutoPauses.get(automation, projectId)?.pausedAt) {
          repos.sailAutoPauses.pause(automation, projectId, at, PAUSED_ON_BOARD);
        }
      }

      // The values custom automations read, the board's and each project's, under this runner's ids.
      repos.settings.set("automationVariables", config.variables.board);
      for (const mapping of repos.workingCopies.allProjects()) {
        const project = repos.projects.get(mapping.projectId);
        if (!project || mapping.boardId === null) continue;
        const variables = config.variables.projects[mapping.boardId] ?? [];
        if (JSON.stringify(variables) !== JSON.stringify(project.variables)) {
          repos.projects.update({ ...project, variables });
        }
      }

      // What a pinned automation did on the board: history this engine counts, with its keys in this runner's ids.
      for (const run of config.history) {
        const projectId = run.projectId ? projectFor(run.projectId) : null;
        if (!projectId || !run.projectId || repos.sailRuns.get(run.id)) continue;
        const dedupeKey = swapId(run.dedupeKey, run.projectId, projectId);
        if (repos.sailRuns.exists(run.automation, dedupeKey, run.dryRun)) continue;
        repos.sailRuns.insert({ ...run, taskId: null, projectId, dedupeKey, machine: BOARD_HISTORY });
      }
      // Task-less runs the board retried (its own, or history it sent): retired here too, so the engine acts again.
      for (const id of config.retried) {
        const run = repos.sailRuns.get(id);
        if (!run || isRetried(run.dedupeKey)) continue;
        const retired: SailRun = {
          ...run,
          dedupeKey: `${RETRIED_PREFIX}${run.id}:${run.dedupeKey}`,
          needsAttention: false,
          updatedAt: core.now().toISOString(),
        };
        repos.sailRuns.update(retired);
        // History the board sent is the board's already; only this runner's own goes back.
        if (!run.machine) deps.logRun?.(retired);
      }

      // What another machine last did on other people's PRs here: this one goes on from it, unless it knows later.
      for (const { projectId: boardId, reviews } of config.otherPrs) {
        const projectId = projectFor(boardId);
        if (!projectId) continue;
        for (const state of reviews) {
          const own = repos.repoPrReviews.get(state.host, state.repo, state.number);
          if (!own || own.updatedAt < state.updatedAt) {
            repos.repoPrReviews.upsert({ ...state, projectId, taskId: null });
          }
        }
      }

      repos.workingCopies.setState(STATE_KEY, JSON.stringify(config));
      repos.workingCopies.setState(GATED_STATE, config.approvals ? "1" : "0");
      fx.sail();
    });
    given = workOf(config);
    return config.projects.filter((p) => !projectFor(p.id));
  };

  const stored = (): MachineSailConfig | null => {
    const raw = repos.workingCopies.state(STATE_KEY);
    if (!raw) return null;
    try {
      return MachineSailConfig.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  };

  return {
    apply(config) {
      const missing = write(config);
      return { revision: config.revision, missing };
    },
    reapply() {
      const config = stored();
      if (config) write(config);
    },
    ownsWork(automation, projectId) {
      if (given === undefined) given = workOf(stored());
      return given ? given.has(`${automation}\n${projectId}`) : null;
    },
    linkedPrs: (projectId) => stored()?.otherPrs.find((prs) => projectFor(prs.projectId) === projectId)?.linked ?? [],
    revision: () => stored()?.revision ?? null,
  };
}
