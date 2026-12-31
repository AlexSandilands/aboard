import { realpath } from "node:fs/promises";
import {
  normalizeWorkspaceKey,
  type CopiedProject,
  type MachineProjectT3,
  type MachineT3Status,
  type Project,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { t3Unavailable, type T3Integration, type T3ShellProject } from "../../integrations/t3/t3.ts";
import { messageOf } from "../../integrations/util.ts";
import { configuredOrigin, remoteIdentity } from "../shared/repositoryOf.ts";
import { asksBeyond, inTurn, NO_ANSWER, type InTurn } from "./folderReads.ts";
import { shortenHome } from "./projectFolders.ts";

// A project's checkout on this runner as a project in this machine's own T3 Code
// (docs/features/fleet.md#its-project-in-t3-code): found by folder, then by the one stored, then by another
// clone of the same repository, and added only when the user asks. Never made twice.

export interface T3ProjectMatch {
  project: T3ShellProject;
  via: "folder" | "repository";
}

const FOLDERS_SILENT =
  "Some of T3 Code's project folders didn't answer, so there is no telling whether it has this project. " +
  "Check the drives they are on, then try again";

/** How long the folders of T3 Code's projects are looked up. */
const LOOK_UP_MS = 2_000;

/**
 * Where each folder really is, its symlinks resolved, so `~/code` and the folder it links to are the same; as given for
 * one that isn't there. Looked up one at a time beside the runner's other reads, so a drive that doesn't answer holds
 * nothing else: what isn't found in time is left out.
 */
async function realFolders(paths: readonly string[], turn: InTurn, ms: number): Promise<Map<string, string>> {
  const deadline = Date.now() + ms;
  const real = new Map<string, string>();
  for (const path of new Set(paths)) {
    const found = await turn(() => realpath(path).catch(() => path), deadline);
    if (found === NO_ANSWER) break;
    real.set(path, found);
  }
  return real;
}

/** The repository a folder's `origin` names, as configured (as the checkout was checked); null for none. */
export async function originOf(folder: string, runGit: RunGit): Promise<string | null> {
  const url = await configuredOrigin(folder, runGit).catch(() => "");
  return url ? remoteIdentity(url) : null;
}

/**
 * The T3 project for a checkout: the one at the checkout's own folder, else the one stored (when T3 still has it),
 * else one whose folder is a clone of the same repository. Null when T3 has none; throws, as T3 Code not answering does,
 * when a folder that couldn't be looked up in time may be the one, so nobody adds the project a second time.
 */
export async function matchT3Project(input: {
  checkout: string;
  remote: string | null;
  storedId: string | null;
  projects: readonly T3ShellProject[];
  remoteOf: (folder: string) => Promise<string | null>;
  /** The home folder and system, for what macOS asks about; this computer's unless a test sets it. */
  home: string;
  platform?: NodeJS.Platform;
  turn?: InTurn;
  ms?: number;
}): Promise<T3ProjectMatch | null> {
  // With none to match, the checkout's own lookup could only fail behind some other read that is stuck.
  if (input.projects.length === 0) return null;
  const { checkout, turn = inTurn, ms = LOOK_UP_MS } = input;
  const real = await realFolders([checkout, ...input.projects.map((p) => p.workspaceRoot)], turn, ms);
  const folderKey = (path: string) => normalizeWorkspaceKey(real.get(path) ?? path);
  const key = folderKey(checkout);
  const via = (project: T3ShellProject): T3ProjectMatch["via"] =>
    folderKey(project.workspaceRoot) === key ? "folder" : "repository";
  const atFolder = input.projects.find((p) => folderKey(p.workspaceRoot) === key);
  if (atFolder) return { project: atFolder, via: "folder" };
  const stored = input.storedId ? input.projects.find((p) => p.id === input.storedId) : undefined;
  if (stored) return { project: stored, via: via(stored) };
  const unread = [checkout, ...input.projects.map((p) => p.workspaceRoot)].some((path) => !real.has(path));
  if (!input.remote) {
    if (unread) throw t3Unavailable(FOLDERS_SILENT);
    return null;
  }
  // Nobody chose T3 Code's other folders here, so none that macOS would ask about is read, nor one that didn't answer.
  const readable = input.projects.filter((p) => {
    const folder = real.get(p.workspaceRoot);
    if (folder === undefined) return false;
    return !asksBeyond(real.get(checkout) ?? checkout, folder, input.home, input.platform ?? process.platform);
  });
  const remotes = await Promise.all(readable.map((p) => input.remoteOf(p.workspaceRoot).catch(() => null)));
  const same = readable.find((_, i) => remotes[i] === input.remote);
  if (same) return { project: same, via: "repository" };
  if (unread) throw t3Unavailable(FOLDERS_SILENT);
  return null;
}

export interface RunnerT3Projects {
  /** Whether this machine's T3 Code has the board's project; a match is stored on the runner's copy. */
  state(project: Pick<CopiedProject, "id" | "remote">, machineName: string): Promise<MachineProjectT3>;
  /** Adds the checkout to T3 Code here unless it has a project for it already. Throws a sentence when it can't. */
  add(project: CopiedProject, machineName: string): Promise<MachineProjectT3>;
  /**
   * For a launch: the T3 project of one of the board's projects here, in the card's order (folder, stored, repository),
   * stored as it is found. Null for a project of the runner's own, which the stored id or folder decides as anywhere.
   */
  findForLaunch(project: Project, projects: readonly T3ShellProject[]): Promise<T3ShellProject | null>;
  /** Why a launch found no T3 project for one of the runner's copies, saying where to add it. */
  missingSentence(project: Project): string;
}

const answer = (
  state: MachineProjectT3["state"],
  rest: Partial<Omit<MachineProjectT3, "state">> = {},
): MachineProjectT3 => ({ state, t3Project: null, via: null, canAdd: false, detail: null, ...rest });

/** What a T3 Code that can't be asked means for the project, in the machine's words. */
function notConnected(status: MachineT3Status, machine: string): MachineProjectT3 | null {
  switch (status.state) {
    case "not-running":
      return answer("not-connected", { detail: status.detail ?? `T3 Code isn't running on ${machine}` });
    case "not-connected":
      return answer("not-connected", { detail: `T3 Code on ${machine} isn't connected` });
    case "error":
      return answer("not-connected", { detail: status.detail ?? `T3 Code on ${machine} refused the connection` });
    default:
      return null;
  }
}

export function createRunnerT3Projects(deps: {
  services: () => Pick<Services, "workingCopies" | "projects">;
  t3: Pick<T3Integration, "liveProjects" | "createProject">;
  /** This machine's T3 Code, as `/fleet/status` reports it. */
  t3Status: () => MachineT3Status;
  runGit: RunGit;
  /** The home folder, so a folder reads as `~/…`. */
  home: string;
  /** How folders are looked up; the runner's own way unless a test sets it. */
  turn?: InTurn;
}): RunnerT3Projects {
  const look = { home: deps.home, ...(deps.turn ? { turn: deps.turn, ms: 50 } : {}) };
  const remoteOf = (folder: string) => originOf(folder, deps.runGit);

  /** The runner's copy of a board project and its checkout, or why there is none. */
  const local = (
    project: Pick<CopiedProject, "id" | "remote">,
    machine: string,
  ): { own: Project; checkout: string } | { error: string } => {
    const copies = deps.services().workingCopies;
    const copied = { ...project, title: "", remoteUrl: null };
    const own = copies.projectFor(copied);
    const checkout = copies.checkoutOf(copied);
    if (!own || checkout === null) return { error: `Choose the project's folder on ${machine} first` };
    return { own, checkout };
  };

  const matched = (own: Project, match: T3ProjectMatch): MachineProjectT3 => {
    deps.services().projects.setT3Project(own.id, match.project.id);
    return answer("in-t3", {
      t3Project: {
        id: match.project.id,
        title: match.project.title,
        path: shortenHome(match.project.workspaceRoot, deps.home),
      },
      via: match.via,
    });
  };

  const state: RunnerT3Projects["state"] = async (project, machine) => {
    const found = local(project, machine);
    if ("error" in found) return answer("unavailable", { detail: found.error });
    const status = deps.t3Status();
    const off = notConnected(status, machine);
    if (off) return off;
    let projects: T3ShellProject[];
    try {
      projects = await deps.t3.liveProjects();
    } catch (error) {
      return answer("unavailable", { detail: messageOf(error) });
    }
    let match: T3ProjectMatch | null;
    try {
      match = await matchT3Project({
        checkout: found.checkout,
        remote: project.remote,
        storedId: found.own.t3ProjectId,
        projects,
        remoteOf,
        ...look,
      });
    } catch (error) {
      return answer("unavailable", { detail: messageOf(error) });
    }
    if (match) return matched(found.own, match);
    const readOnly = status.state === "read-only";
    const detail = readOnly
      ? `This connection to T3 Code on ${machine} can only read; pair a link that allows “Operate tasks” to add it`
      : null;
    // The stored one is still kept, so a launch says the same until it is added again.
    return answer(found.own.t3ProjectId ? "gone" : "not-in-t3", { canAdd: !readOnly, detail });
  };

  const add = async (project: CopiedProject, machine: string): Promise<MachineProjectT3> => {
    const now = await state(project, machine);
    if (now.state === "in-t3") return now;
    if (!now.canAdd) throw new AppError("CONFLICT", now.detail ?? `Can't add it to T3 Code on ${machine} now`);
    const found = local(project, machine);
    if ("error" in found) throw new AppError("CONFLICT", found.error);
    const made = await deps.t3.createProject({ title: project.title, workspaceRoot: found.checkout });
    return matched(found.own, { project: made, via: "folder" });
  };
  /** Adds under way, by the board's project: a second Add (two windows, a double click) waits for the first. */
  const adding = new Map<string, Promise<MachineProjectT3>>();

  return {
    state,

    add(project, machine) {
      const going = adding.get(project.id);
      if (going) return going;
      const run = add(project, machine).finally(() => adding.delete(project.id));
      adding.set(project.id, run);
      return run;
    },

    async findForLaunch(project, projects) {
      const mapping = deps
        .services()
        .workingCopies.boardProjects()
        .find((p) => p.project.id === project.id);
      if (!mapping?.checkout || !mapping.remoteUrl) return null;
      const match = await matchT3Project({
        checkout: mapping.checkout,
        remote: remoteIdentity(mapping.remoteUrl),
        storedId: project.t3ProjectId,
        projects,
        remoteOf,
        ...look,
      });
      if (!match) return null;
      deps.services().projects.setT3Project(project.id, match.project.id);
      return match.project;
    },

    missingSentence(project) {
      // The board may call this machine by another name, and prefixes it ("On engine: …"), so the sentence names none.
      const where = "Settings › Projects";
      return project.t3ProjectId
        ? `${project.title}'s project in T3 Code here was removed; add it again under ${where}`
        : `${project.title} isn't a project in T3 Code here yet; add it under ${where}`;
    },
  };
}
