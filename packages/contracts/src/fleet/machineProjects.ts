import { z } from "zod";
import { defineMachineOperation } from "./machineOperations.ts";
import { MachineProjectChecks } from "../projectChecks.ts";
import { CopiedProject } from "./workingCopies.ts";

// Each project's checkout on a machine (docs/features/fleet.md#projects-on-a-machine, ADR 0019): the folder
// the user chose there, or a clone they asked for. A runner never clones a project on its own.

/**
 * `GET`: the runner's checkouts, and folders under the machine user's home that are clones of `remote`.
 * `PUT /fleet/projects/:id`: check a folder for one of the board's projects, and use it unless `dryRun`.
 */
export const FLEET_PROJECTS_PATH = "/fleet/projects";
export const fleetProjectPath = (projectId: string): string =>
  `${FLEET_PROJECTS_PATH}/${encodeURIComponent(projectId)}`;

/**
 * `ready`: the folder the user chose is there. `missing`: it was chosen and isn't there any more. `not-set-up`: no
 * folder was chosen on this machine (a runner's own clone from before ADR 0019 is not one).
 */
export const MachineCheckoutState = z.enum(["ready", "missing", "not-set-up"]);
export type MachineCheckoutState = z.infer<typeof MachineCheckoutState>;

/** One of the board's projects as the runner has it. */
export const MachineCheckout = z.object({
  /** The board's id for the project. */
  projectId: z.string(),
  title: z.string(),
  /** The folder chosen, with the home folder written `~`; null when none was. */
  path: z.string().nullable(),
  state: MachineCheckoutState,
});
export type MachineCheckout = z.infer<typeof MachineCheckout>;

/**
 * `POST`: the repository each of these folders on the machine is the main checkout of by now. The board names its folder
 * projects' folders there (cortex.md#projects-by-machine-and-folder), as the machine only knows of one it ran something
 * for, so it learns of a remote without an agent's call that names the folder.
 */
export const FLEET_FOLDER_REMOTES_PATH = "/fleet/folders/remotes";

export const MachineFolderRemotesRequest = z.object({ folders: z.array(z.string().min(1).max(1024)) });
export type MachineFolderRemotesRequest = z.infer<typeof MachineFolderRemotesRequest>;

export const MachineFolderRemotes = z.object({
  /** Only those the machine could look at: the board keeps what it knew of one that isn't there now, say. */
  remotes: z.array(
    z.object({
      /** The folder as the board spelled it. */
      folder: z.string(),
      /** The address its `origin` names, `github.com/owner/repo`; null when it is no main checkout of one. */
      repository: z.string().nullable(),
    }),
  ),
});
export type MachineFolderRemotes = z.infer<typeof MachineFolderRemotes>;

/** `GET /fleet/projects?remote=host/owner/repo`: with `remote`, the answer also suggests folders. */
export const MachineProjectsQuery = z.object({ remote: z.string().trim().min(1).max(300).optional() });
export type MachineProjectsQuery = z.infer<typeof MachineProjectsQuery>;

export const MachineProjectsResponse = z.object({
  projects: z.array(MachineCheckout),
  /** Main checkouts of `remote` found under the home folder, `~`-relative, nearest first; empty without `remote`. */
  suggestions: z.array(z.string()),
});
export type MachineProjectsResponse = z.infer<typeof MachineProjectsResponse>;

/** A folder on the machine as the user types it: absolute, or starting with `~`. */
export const MachineFolder = z.string().trim().min(1).max(1024);

/** `PUT /fleet/projects/:id`. `dryRun` checks the folder and changes nothing. */
export const SetMachineCheckoutRequest = z.object({
  project: CopiedProject,
  path: MachineFolder,
  dryRun: z.boolean().default(false),
  /** What the board calls the machine, for the sentences it answers with; its own name otherwise. */
  machineName: z.string().max(100).optional(),
});
export type SetMachineCheckoutRequest = z.infer<typeof SetMachineCheckoutRequest>;

/** What the machine found in a folder: whether it can be the project's checkout, and why not. */
export const MachineCheckoutCheck = z.object({
  ok: z.boolean(),
  /** The folder as it will be recorded (symlinks resolved, home written `~`); null when there is none to show. */
  path: z.string().nullable(),
  /** The branch checked out there, when it is a checkout. */
  branch: z.string().nullable(),
  /** Why it can't be used, in a sentence; null when it can. */
  error: z.string().nullable(),
});
export type MachineCheckoutCheck = z.infer<typeof MachineCheckoutCheck>;

/**
 * The one way a project is cloned on a machine: into a folder the user named, from a URL of the same repository, as
 * a task-less job the board follows. The board then sets the clone as the project's checkout.
 */
export const CLONE_PROJECT_OPERATION = defineMachineOperation({
  id: "project.clone",
  scopes: ["machine"],
  args: z.object({
    /** Where to clone: a folder that doesn't exist yet or is empty. */
    path: MachineFolder,
    url: z.string().trim().min(1).max(2_000),
    /** `host/owner/repo` the URL must name. */
    remote: z.string().trim().min(1).max(300),
  }),
  timeoutMs: 30 * 60_000,
});

// --- The board's API (Settings › Projects › Folder on a machine) ---

/** A URL a project can be cloned over, and whether pushes over its transport already work on the machine. */
export const MachineCloneUrl = z.object({
  url: z.string(),
  transport: z.enum(["https", "ssh"]),
  /** Another project on the machine pushes over this transport to the same host; null when nothing says either way. */
  pushes: z.boolean().nullable(),
});
export type MachineCloneUrl = z.infer<typeof MachineCloneUrl>;

/** A clone the board asked a machine for, as it goes. Kept in memory until it ends well or the user dismisses it. */
export const MachineCloneProgress = z.object({
  state: z.enum(["running", "failed"]),
  path: z.string(),
  /** git's last progress line ("Receiving objects: 42%"); null before it says anything. */
  progress: z.string().nullable(),
  error: z.string().nullable(),
});
export type MachineCloneProgress = z.infer<typeof MachineCloneProgress>;

/**
 * `unknown`: the board hasn't heard from the machine since it started, or the machine is too old to say. Otherwise
 * as the runner reported it.
 */
export const MachineProjectState = z.enum([...MachineCheckoutState.options, "unknown"]);
export type MachineProjectState = z.infer<typeof MachineProjectState>;

/** One of the board's projects with a repository, and its checkout on one machine. */
export const MachineProjectView = z.object({
  projectId: z.string(),
  title: z.string(),
  /** `host/owner/repo`. */
  remote: z.string(),
  state: MachineProjectState,
  path: z.string().nullable(),
  /**
   * When the machine last reported the folder, for a view that comes from Cortex's map because the machine can't be
   * asked now (it's offline, or hasn't answered since Cortex started); null when the view is the machine's own report.
   */
  seenAt: z.string().nullable().optional(),
  /** The URLs to offer for a clone, the one to choose first at the top. */
  cloneUrls: z.array(MachineCloneUrl),
  clone: MachineCloneProgress.nullable(),
  /**
   * The project's checklist as last run there (projectChecks.ts); null while it is off or has no accepted check, or the
   * folder isn't set up there.
   */
  checks: MachineProjectChecks.nullable().optional(),
});
export type MachineProjectView = z.infer<typeof MachineProjectView>;

/** `GET /api/fleet/:id/projects`. */
export const MachineProjectsView = z.object({
  /** Why the machine's projects can't be set up from here (too old, not connected, a board's own runner); null when they can. */
  blocked: z.string().nullable(),
  projects: z.array(MachineProjectView),
});
export type MachineProjectsView = z.infer<typeof MachineProjectsView>;

/** `POST /api/fleet/:id/projects/:projectId/check` and `PUT /api/fleet/:id/projects/:projectId`. */
export const MachineCheckoutInput = z.object({ path: MachineFolder });
export type MachineCheckoutInput = z.infer<typeof MachineCheckoutInput>;

/** `POST /api/fleet/:id/projects/:projectId/clone`. */
export const CloneMachineProjectInput = z.object({ path: MachineFolder, url: z.string().trim().min(1).max(2_000) });
export type CloneMachineProjectInput = z.infer<typeof CloneMachineProjectInput>;

/** `GET /api/fleet/:id/projects/:projectId/suggestions`. */
export const MachineFolderSuggestions = z.object({ suggestions: z.array(z.string()) });
export type MachineFolderSuggestions = z.infer<typeof MachineFolderSuggestions>;

// --- A machine as a choice of where a project's tasks run (docs/features/fleet.md#choosing-the-machine) ---

/**
 * `ready`: the project's folder is there. `not-set-up`: no folder was chosen there, or the chosen one is gone; Set up
 * comes first. `unknown`: the machine can't say (an older runner, not heard from yet, a project with no repository);
 * it can be chosen, and the hand-over finds out. `unavailable`: it can't take the project for another reason, in
 * `reason`. `offline`: it can't be reached now.
 */
export const MachineOptionState = z.enum(["ready", "not-set-up", "unknown", "unavailable", "offline"]);
export type MachineOptionState = z.infer<typeof MachineOptionState>;

export interface MachineOption {
  state: MachineOptionState;
  /** The project's folder there, `~`-relative, when one was chosen. */
  folder: string | null;
  /** Why it can't be chosen as it is, in a sentence fragment; null when nothing needs saying. */
  reason: string | null;
}

/** How a machine reads as a choice for a project, from its link and its checkout of the project (undefined: not known). */
export function machineOptionOf(
  offline: boolean,
  checkout: Pick<MachineProjectView, "state" | "path"> | undefined,
): MachineOption {
  const folder = checkout?.path ?? null;
  if (offline) return { state: "offline", folder, reason: "Can't be reached" };
  switch (checkout?.state) {
    case "ready":
      return { state: "ready", folder, reason: null };
    case "not-set-up":
      return { state: "not-set-up", folder: null, reason: "Not set up" };
    case "missing":
      return { state: "not-set-up", folder, reason: `${folder ?? "Its folder"} isn't there any more` };
    default:
      return { state: "unknown", folder: null, reason: null };
  }
}

// --- The project in the machine's own T3 Code (docs/features/fleet.md#its-project-in-t3-code) ---

/**
 * `GET /fleet/projects/:id/t3?remote=…`: whether the machine's T3 Code has a project for the checkout there, matched
 * by folder, then by the project the runner stored, then by repository. `POST` adds one when it has none.
 */
export const fleetProjectT3Path = (projectId: string): string => `${fleetProjectPath(projectId)}/t3`;

export const MachineProjectT3Query = z.object({
  remote: z.string().trim().min(1).max(300),
  machineName: z.string().max(100).optional(),
});
export type MachineProjectT3Query = z.infer<typeof MachineProjectT3Query>;

/** `POST /fleet/projects/:id/t3`: add the checkout to the machine's T3 Code, as the board's project is called. */
export const AddMachineProjectT3Request = z.object({
  project: CopiedProject,
  machineName: z.string().max(100).optional(),
});
export type AddMachineProjectT3Request = z.infer<typeof AddMachineProjectT3Request>;

/**
 * `in-t3`: T3 Code there has a project for the checkout. `not-in-t3`: it has none. `gone`: the one it had was removed
 * there. `not-connected`: the machine's T3 Code isn't running or connected, so nothing can be told. `unavailable`:
 * anything else that keeps the board from knowing (an older runner, the folder not set up, the machine away).
 */
export const MachineProjectT3State = z.enum(["in-t3", "not-in-t3", "gone", "not-connected", "unavailable"]);
export type MachineProjectT3State = z.infer<typeof MachineProjectT3State>;

export const MachineProjectT3 = z.object({
  state: MachineProjectT3State,
  /** The T3 Code project when `in-t3`: its folder with the home folder written `~`. */
  t3Project: z.object({ id: z.string(), title: z.string(), path: z.string() }).nullable(),
  /** How it was found: the checkout's own folder, or another clone of the same repository. */
  via: z.enum(["folder", "repository"]).nullable(),
  /** Whether Add can make one now (not when the connection is read-only). */
  canAdd: z.boolean(),
  /** Why, in a sentence, for the states that need one; null otherwise. */
  detail: z.string().nullable(),
});
export type MachineProjectT3 = z.infer<typeof MachineProjectT3>;
