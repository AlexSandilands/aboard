import {
  ApiErrorBody,
  CLONE_PROJECT_OPERATION,
  FLEET_PROJECTS_PATH,
  FS_BROWSE_OPERATION,
  FsBrowseOperationResult,
  PROJECT_ICONS_OPERATION,
  ProjectIconsResult,
  type FsBrowseResult,
  type ProjectIconCandidates,
  MachineCheckoutCheck,
  MachineProjectsResponse,
  fleetProjectPath,
  fleetProjectT3Path,
  MachineProjectT3,
  type AddMachineProjectT3Request,
  type CloneMachineProjectInput,
  type CopiedProject,
  type MachineCloneProgress,
  type MachineCloneUrl,
  type MachineProjectState,
  type MachineProjectView,
  type MachineProjectsView,
  type Project,
  type SetMachineCheckoutRequest,
  remoteRepo,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import { folderTarget, repositoryOf } from "../shared/repositoryOf.ts";
import type { FleetIntegration } from "./index.ts";
import { operationMachine } from "./operationMachine.ts";
import type { ProjectChecks } from "./projectChecks.ts";
import type { RemoteWork } from "./remoteWork.ts";

// The board's side of each project's folder on a machine (docs/features/fleet.md#projects-on-a-machine,
// ADR 0019): a machine's folders in each project's settings and the Set up dialog. The machine checks and records the folder;
// the board shows what it last reported, and follows a clone it asked for.

export interface MachineProjects {
  /** The board's projects with a repository, each with its checkout on the machine as last reported. */
  view(machineId: string): Promise<MachineProjectsView>;
  /**
   * The project's checkout there as the machine last reported it, read from memory: `unknown` while it can't say (a
   * board's own runner, an older one, one not heard from since the board started). Doesn't look at the repository.
   */
  state(machineId: string, projectId: string): MachineProjectState;
  /** Clones of the project's repository the machine found under its user's home folder. */
  suggestions(machineId: string, projectId: string): Promise<string[]>;
  /** Whether a folder on the machine can be the project's checkout, changing nothing. */
  check(machineId: string, projectId: string, path: string): Promise<MachineCheckoutCheck>;
  /** Makes a folder on the machine the project's checkout there. Throws the machine's sentence when it can't be. */
  set(machineId: string, projectId: string, path: string): Promise<MachineCheckoutCheck>;
  /**
   * `check`, or with `dryRun` false `set`, for a project that isn't keyed by `repository` (its address) yet: a folder
   * about to be added as that repository's project, or a folder project about to be keyed by it. Unlike `set` it has no
   * checks proposed: that is an agent's run, and nobody set the project up.
   */
  asCheckout(
    machineId: string,
    project: Pick<Project, "id" | "title">,
    repository: string,
    path: string,
    opts: { dryRun: boolean },
  ): Promise<MachineCheckoutCheck>;
  /** Starts a clone on the machine, then sets it as the checkout; follow it in `view`. */
  clone(machineId: string, projectId: string, input: CloneMachineProjectInput): void;
  /** Cancels a clone still going, or forgets one that failed. */
  dismissClone(machineId: string, projectId: string): void;
  /** Whether the machine's own T3 Code has the project's checkout there. Never throws: what can't be known says why. */
  t3(machineId: string, projectId: string): Promise<MachineProjectT3>;
  /** Adds the checkout to the machine's T3 Code, unless it has it already. Throws the machine's sentence. */
  addToT3(machineId: string, projectId: string): Promise<MachineProjectT3>;
  /** The machine's sub-folders of `path` (its user's home folder when empty), for a folder picker. */
  browse(machineId: string, path: string | undefined): Promise<FsBrowseResult>;
  /**
   * The images in the project's folder on the machine (or one that has the project, when none is named) that the icon
   * picker offers, with their bytes, so the chosen one is stored with the project.
   */
  icons(projectId: string, machineId: string | null): Promise<ProjectIconCandidates>;
  /**
   * Tells the machine the board no longer has the project (moved to another board, or deleted), so its folder there
   * stops being this board's. Never throws: null once it is forgotten (or the machine never had it), otherwise why
   * not, with what to do (an older machine is to be updated; one holding a task of it, asked again later).
   */
  forget(machineId: string, projectId: string): Promise<string | null>;
  /** The machine said how it is, its projects' folders included: one the board no longer has is forgotten there. */
  connected(machineId: string): void;
}

/** How long a machine that couldn't forget a project the board no longer has waits before it is asked again. */
const FORGET_RETRY_MS = 10 * 60_000;

export function createMachineProjects(deps: {
  services: () => Services;
  fleet: Pick<
    FleetIntegration,
    "request" | "can" | "checkouts" | "clonesProjects" | "refresh" | "machine" | "waitFor" | "reading"
  >;
  work: Pick<RemoteWork, "taskless">;
  /** The project's checklist on the machine, shown on its row, and what a folder just set starts. */
  checks?: Pick<ProjectChecks, "forMachine" | "checkoutSet">;
  bus: EventBus;
  runGit: RunGit;
  log?: Logger;
  now?: () => Date;
}): MachineProjects {
  const log = deps.log ?? console;
  /** `finished`: set up on the machine, kept as running until the machine's report reads the folder ready. */
  const clones = new Map<string, MachineCloneProgress & { abort: AbortController; finished?: boolean }>();
  const cloneKey = (machineId: string, projectId: string) => `${machineId}\0${projectId}`;
  const changed = () => deps.bus.publish({ type: "fleet.changed" });

  // A project the board no longer has (deleted, or moved to another board) is forgotten on each machine whose report
  // still lists it, again on a later report when a machine couldn't be asked, refused, or ran an older version.
  /** When each machine last failed to forget a project; IN_FLIGHT while it is being asked. */
  const forgetTried = new Map<string, number>();
  const IN_FLIGHT = Number.POSITIVE_INFINITY;
  /** What each machine last answered when it couldn't forget a project: logged once, not on every retry. */
  const forgetNotes = new Map<string, string>();
  const now = () => (deps.now ?? (() => new Date()))().getTime();
  const boardHas = (projectId: string): boolean => {
    try {
      deps.services().projects.get(projectId);
      return true;
    } catch (error) {
      // Only a project the board doesn't have is forgotten: a database that can't be read says nothing of it.
      return !(error instanceof AppError && error.code === "NOT_FOUND");
    }
  };
  const forgetGone = (machineId: string) => {
    for (const { projectId } of deps.fleet.checkouts(machineId) ?? []) {
      if (boardHas(projectId)) continue;
      const key = cloneKey(machineId, projectId);
      const tried = forgetTried.get(key);
      if (tried !== undefined && (tried === IN_FLIGHT || now() - tried < FORGET_RETRY_MS)) continue;
      forgetTried.set(key, IN_FLIGHT);
      void (async () => {
        const note = await forget(machineId, projectId);
        if (note) {
          forgetTried.set(key, now());
          if (forgetNotes.get(key) !== note) log.warn(`[fleet] ${note}`);
          forgetNotes.set(key, note);
        } else {
          forgetTried.delete(key);
          forgetNotes.delete(key);
        }
      })();
    }
  };
  deps.bus.subscribe((event) => {
    if (event.type === "project.deleted") for (const { id } of deps.services().fleet.list()) forgetGone(id);
  });

  /** The project as a machine knows it, with its repository; throws for one with none, which needs no folder. */
  const copiedOf = async (projectId: string): Promise<CopiedProject & { remote: string; remoteUrl: string }> => {
    const project = deps.services().projects.get(projectId);
    const found = await repositoryOf(project, deps.runGit);
    if (!found)
      throw new AppError("VALIDATION", `${project.title} has no repository, so it needs no folder on a machine`);
    return { id: project.id, title: project.title, ...found };
  };

  /** Why the machine's projects can't be set up from here, or null when they can. */
  const blockedReason = (machineId: string): string | null => {
    const machine = deps.services().fleet.get(machineId);
    if (deps.fleet.clonesProjects(machineId)) {
      return `${machine.name} is part of a board's own install, which clones the projects it is given by itself`;
    }
    const can = deps.fleet.can(machineId, "checkouts");
    if (can === false) {
      return `${machine.name} runs a version that clones projects by itself; update it to choose each project's folder there`;
    }
    if (can === null) return `${machine.name} hasn't answered yet; its projects show once it is connected`;
    return null;
  };

  const assertCan = (machineId: string) => {
    const reason = blockedReason(machineId);
    if (reason) throw new AppError("CONFLICT", reason);
  };

  /** The machine's answer, or its refusal as an AppError with its own sentence. */
  const call = async <T>(
    machineId: string,
    path: string,
    init: RequestInit | undefined,
    parse: (json: unknown) => T,
    timeoutMs?: number,
  ): Promise<T> => {
    const machine = deps.services().fleet.get(machineId);
    const res = await deps.fleet.request(machineId, path, init, timeoutMs ? { timeoutMs } : undefined);
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const refused = ApiErrorBody.safeParse(json);
      if (refused.success) throw new AppError(refused.data.error.code, refused.data.error.message);
      throw new AppError(
        "CONFLICT",
        res.status === 404
          ? `${machine.name} runs a version that can't set up projects; update it first`
          : `${machine.name} answered ${res.status}`,
      );
    }
    return parse(json);
  };

  const put = (machineId: string, request: Omit<SetMachineCheckoutRequest, "machineName">) => {
    const body: SetMachineCheckoutRequest = { ...request, machineName: deps.services().fleet.get(machineId).name };
    return call(
      machineId,
      fleetProjectPath(body.project.id),
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      (json) => MachineCheckoutCheck.parse(json),
      // A folder's check runs git a few times; a slow disk shouldn't read as a failure.
      15_000,
    );
  };

  const setCheckout = async (machineId: string, project: CopiedProject & { remote: string }, path: string) => {
    const check = await put(machineId, { project, path, dryRun: false });
    deps.services().projectFolders.chosen(machineId, project.id, check.path ?? path, project.remote);
    // Shown at once, not after the next half-minute check.
    await deps.fleet.refresh(machineId);
    changed();
    return check;
  };

  /**
   * The URLs to offer for a clone: the board's own `origin` and the same repository over the other transport, the
   * one pushes already work over on the machine (its checks) first.
   */
  const cloneUrlsOf = (machineId: string, remoteUrl: string): MachineCloneUrl[] => {
    const repo = remoteRepo(remoteUrl);
    if (!repo) return [];
    const own: MachineCloneUrl["transport"] = /^https?:\/\//i.test(remoteUrl) ? "https" : "ssh";
    const urls: Record<MachineCloneUrl["transport"], string> = {
      https: own === "https" ? remoteUrl : `https://${repo.host}/${repo.repo}.git`,
      ssh: own === "ssh" ? remoteUrl : `git@${repo.host}:${repo.repo}.git`,
    };
    const pushes = deps.fleet.machine(machineId)?.pushes ?? [];
    const works = (transport: MachineCloneUrl["transport"]): boolean | null => {
      const tried = pushes.filter((p) => p.host === repo.host && p.transport === transport);
      if (tried.some((p) => p.state === "ok")) return true;
      return tried.some((p) => p.state === "failing") ? false : null;
    };
    const rank = (t: MachineCloneUrl["transport"]) => (works(t) === true ? 0 : t === own ? 1 : 2);
    return (["https", "ssh"] as const)
      .map((transport) => ({ url: urls[transport], transport, pushes: works(transport) }))
      .sort((a, b) => rank(a.transport) - rank(b.transport));
  };

  const startClone = async (
    machineId: string,
    project: CopiedProject & { remote: string },
    input: CloneMachineProjectInput,
    entry: MachineCloneProgress & { abort: AbortController },
  ) => {
    const result = (await deps.work.taskless(
      machineId,
      { scope: "machine" },
      CLONE_PROJECT_OPERATION,
      { path: input.path, url: input.url, remote: project.remote },
      {
        signal: entry.abort.signal,
        onUpdate: (patch) => {
          if (typeof patch.progress === "string") {
            entry.progress = patch.progress;
            changed();
          }
        },
      },
    )) as { path?: unknown } | null;
    const path = typeof result?.path === "string" ? result.path : input.path;
    const check = await put(machineId, { project, path, dryRun: false });
    deps.services().projectFolders.chosen(machineId, project.id, check.path ?? path, project.remote);
  };

  async function forget(machineId: string, projectId: string): Promise<string | null> {
    let name = machineId;
    try {
      name = deps.services().fleet.get(machineId).name;
      const query = new URLSearchParams({ machineName: name });
      const res = await deps.fleet.request(machineId, `${fleetProjectPath(projectId)}?${query.toString()}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const json: unknown = await res.json().catch(() => null);
        const refused = ApiErrorBody.safeParse(json);
        if (refused.success) return refused.data.error.message;
        return res.status === 404
          ? `${name} runs a version that can't forget a project's folder, so an agent there that names only the folder may be refused as working for two boards; update it`
          : `${name} answered ${res.status} when asked to forget the project's folder`;
      }
      await deps.fleet.refresh(machineId);
      changed();
      return null;
    } catch (error) {
      return `${name} couldn't be asked to forget the project's folder: ${messageOf(error)}`;
    }
  }

  /**
   * What the machine answered, or why not as a refusal the picker shows: a job's failure comes back as a plain error
   * ("Folder not found: …"), which a route would otherwise answer as an internal one.
   */
  const refusal = async <T>(answer: Promise<T>): Promise<T> => {
    try {
      return await answer;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("CONFLICT", messageOf(error));
    }
  };

  /** The machine's own report when it can be read now; null while blocked or not heard from. */
  const live = (machineId: string) => (blockedReason(machineId) ? null : deps.fleet.checkouts(machineId));

  return {
    forget,
    connected: forgetGone,

    async browse(machineId, path) {
      const machine = deps.services().fleet.get(machineId);
      if (deps.fleet.can(machineId, "fsBrowse") === false) {
        throw new AppError("CONFLICT", `${machine.name} runs a version that can't list its folders; update it first`);
      }
      const raw = await refusal(
        deps.work.taskless(machineId, { scope: "machine" }, FS_BROWSE_OPERATION, path ? { path } : {}),
      );
      return FsBrowseOperationResult.parse(raw);
    },

    async icons(projectId, machineId) {
      const services = deps.services();
      const project = services.projects.get(projectId);
      const chosen =
        machineId ?? operationMachine(services, deps.fleet, { projectId, capability: "projectIcons" }).machineId;
      const machine = services.fleet.get(chosen);
      if (deps.fleet.can(chosen, "projectIcons") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't read a project's images; update it first`,
        );
      }
      const raw = await refusal(
        deps.work.taskless(
          chosen,
          { scope: "project", projectId, ...folderTarget(project, chosen) },
          PROJECT_ICONS_OPERATION,
          {},
        ),
      );
      return { machineId: chosen, ...ProjectIconsResult.parse(raw) };
    },

    state(machineId, projectId) {
      if (deps.fleet.clonesProjects(machineId)) return "unknown";
      const report = live(machineId);
      // A project the machine never had is one not set up there, as in `view`.
      if (report) return report.find((c) => c.projectId === projectId)?.state ?? "not-set-up";
      // Not heard from now: what it last said, kept on the board. A project it said nothing of is still unknown, as
      // the map has no row for a machine that hasn't reported since it was made.
      return deps.services().projectFolders.get(machineId, projectId)?.state ?? "unknown";
    },

    async view(machineId) {
      const blocked = blockedReason(machineId);
      const report = live(machineId);
      const reported = new Map((report ?? []).map((c) => [c.projectId, c]));
      // While it can't be asked, its folders as it last said: shown, with when, and nothing to change from here.
      const kept = new Map(
        report || deps.fleet.clonesProjects(machineId)
          ? []
          : deps
              .services()
              .projectFolders.forMachine(machineId)
              .map((row) => [row.projectId, row]),
      );
      const projects: MachineProjectView[] = [];
      for (const project of deps.services().projects.list()) {
        const found = await repositoryOf(project, deps.runGit);
        if (!found) continue;
        const checkout = reported.get(project.id);
        const last = kept.get(project.id);
        let clone = clones.get(cloneKey(machineId, project.id));
        if (clone?.finished && checkout?.state === "ready") {
          clones.delete(cloneKey(machineId, project.id));
          clone = undefined;
        }
        projects.push({
          projectId: project.id,
          title: project.title,
          remote: found.remote,
          // A project the machine never had is one not set up there, once the machine says anything at all.
          state: report ? (checkout?.state ?? "not-set-up") : (last?.state ?? "unknown"),
          path: checkout?.path ?? last?.path ?? null,
          seenAt: report ? null : (last?.seenAt ?? null),
          cloneUrls: cloneUrlsOf(machineId, found.remoteUrl),
          clone: clone ? { state: clone.state, path: clone.path, progress: clone.progress, error: clone.error } : null,
          checks: deps.checks?.forMachine(machineId, project.id) ?? null,
        });
      }
      return { blocked, projects };
    },

    async suggestions(machineId, projectId) {
      assertCan(machineId);
      const project = await copiedOf(projectId);
      const query = new URLSearchParams({ remote: project.remote });
      // The machine walks its home folder, which can take a couple of seconds.
      const answer = await call(
        machineId,
        `${FLEET_PROJECTS_PATH}?${query.toString()}`,
        undefined,
        (json) => MachineProjectsResponse.parse(json),
        10_000,
      );
      return answer.suggestions;
    },

    async check(machineId, projectId, path) {
      assertCan(machineId);
      return put(machineId, { project: await copiedOf(projectId), path, dryRun: true });
    },

    async set(machineId, projectId, path) {
      assertCan(machineId);
      const check = await setCheckout(machineId, await copiedOf(projectId), path);
      deps.checks?.checkoutSet(machineId, projectId);
      return check;
    },

    async asCheckout(machineId, { id, title }, repository, path, { dryRun }) {
      assertCan(machineId);
      const found = await repositoryOf({ workspaceRoot: null, repository }, deps.runGit);
      if (!found) throw new AppError("VALIDATION", `${repository} isn't a repository address`);
      const project = { id, title, ...found };
      return dryRun ? put(machineId, { project, path, dryRun: true }) : setCheckout(machineId, project, path);
    },

    clone(machineId, projectId, input) {
      assertCan(machineId);
      const key = cloneKey(machineId, projectId);
      const current = clones.get(key);
      if (current?.state === "running" && !current.finished) {
        throw new AppError("CONFLICT", "That project is being cloned there already");
      }
      const entry = {
        state: "running" as const,
        path: input.path,
        progress: null,
        error: null,
        abort: new AbortController(),
      };
      const tracked: MachineCloneProgress & { abort: AbortController; finished?: boolean } = entry;
      clones.set(key, tracked);
      changed();
      void (async () => {
        try {
          await startClone(machineId, await copiedOf(projectId), input, tracked);
          // The report first, then the entry: a view in between reads "cloning", never "not set up, no clone", which
          // a choice waiting on the clone would take for a cancel.
          await deps.fleet.refresh(machineId);
          // A refresh that failed (it never throws) leaves the report from before: the entry stays, as finishing,
          // until a later report reads the folder ready, so the view never reads "not set up, no clone" meanwhile.
          if (deps.fleet.checkouts(machineId)?.some((c) => c.projectId === projectId && c.state === "ready")) {
            clones.delete(key);
          } else {
            tracked.finished = true;
            tracked.progress = "Finishing…";
          }
          deps.checks?.checkoutSet(machineId, projectId);
        } catch (error) {
          if (tracked.abort.signal.aborted) clones.delete(key);
          else {
            tracked.state = "failed";
            tracked.error = messageOf(error);
            log.warn(`[fleet] clone for ${projectId} failed: ${tracked.error}`);
          }
        }
        changed();
      })();
    },

    async t3(machineId, projectId) {
      const unavailable = (detail: string): MachineProjectT3 => ({
        state: "unavailable",
        t3Project: null,
        via: null,
        canAdd: false,
        detail,
      });
      const blocked = blockedReason(machineId);
      if (blocked) return unavailable(blocked);
      const machine = deps.services().fleet.get(machineId);
      if (deps.fleet.can(machineId, "t3Projects") === false) {
        return unavailable(
          `${machine.name} runs a version that can't tell whether its T3 Code has the project; update it`,
        );
      }
      try {
        const project = await copiedOf(projectId);
        const query = new URLSearchParams({ remote: project.remote, machineName: machine.name });
        // T3 Code's shell, and git in each of its project folders for a match by repository.
        return await call(
          machineId,
          `${fleetProjectT3Path(projectId)}?${query.toString()}`,
          undefined,
          (json) => MachineProjectT3.parse(json),
          10_000,
        );
      } catch (error) {
        return unavailable(messageOf(error));
      }
    },

    async addToT3(machineId, projectId) {
      assertCan(machineId);
      const machine = deps.services().fleet.get(machineId);
      if (deps.fleet.can(machineId, "t3Projects") === false) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't add projects to its T3 Code; update it first`,
        );
      }
      const project = await copiedOf(projectId);
      const body: AddMachineProjectT3Request = {
        project: { id: project.id, title: project.title, remote: project.remote, remoteUrl: project.remoteUrl },
        machineName: machine.name,
      };
      const added = await call(
        machineId,
        fleetProjectT3Path(projectId),
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        (json) => MachineProjectT3.parse(json),
        15_000,
      );
      changed();
      return added;
    },

    dismissClone(machineId, projectId) {
      const key = cloneKey(machineId, projectId);
      const entry = clones.get(key);
      if (!entry) return;
      // A finished clone waits only for the machine's report: nothing left to stop.
      if (entry.state === "running" && !entry.finished) entry.abort.abort();
      else clones.delete(key);
      changed();
    },
  };
}
