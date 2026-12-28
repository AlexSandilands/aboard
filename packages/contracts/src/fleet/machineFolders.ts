import { z } from "zod";
import { defineMachineOperation } from "./machineOperations.ts";
import { FsBrowseResult, IconCandidate } from "../schemas.ts";

// What Cortex knows of the folders on its machines, and reads from them for the web, which has no disk of the user's
// to look at (docs/features/fleet.md#projects-on-a-machine): each project's folder on each machine as the machine last
// reported it, a machine's folders to pick one from, and the images in a project's folder to pick its icon from.

/** `ready`: the folder was there when the machine last said. `missing`: it was chosen and wasn't there any more. */
export const ProjectFolderState = z.enum(["ready", "missing"]);
export type ProjectFolderState = z.infer<typeof ProjectFolderState>;

/**
 * One row of Cortex's map of where each project is on each machine (`project_folders`). The runner's own record
 * (`copied_projects`) is the truth on its disk; this is what it last said, kept so that an offline machine's folder
 * still shows and placement knows which machines have the project without asking them.
 */
export const ProjectFolder = z.object({
  projectId: z.string(),
  machineId: z.string(),
  /** The folder there, as the machine reported it (home written `~`) or, until it has, as it was chosen. */
  path: z.string(),
  /** `host/owner/repo` the folder is a clone of, or the git remote noticed in a folder project's folder; null when none. */
  remote: z.string().nullable(),
  state: ProjectFolderState,
  /** When the machine last reported it; null for a folder chosen that it hasn't reported yet. */
  seenAt: z.string().nullable(),
});
export type ProjectFolder = z.infer<typeof ProjectFolder>;

/**
 * `fs.browse`: a machine's sub-folders of `path` (its user's home folder when left out), for the folder pickers. Folders
 * only, hidden ones left out; on Windows "/" lists the drives. It says which repository `path` itself is a checkout of,
 * so a folder added as a project is known by it (cortex.md#adding-a-folder), and which of the folders in it are git
 * repositories. Read only.
 */
export const FS_BROWSE_OPERATION = defineMachineOperation({
  id: "fs.browse",
  whileUpdating: true,
  scopes: ["machine"],
  args: z.object({ path: z.string().max(4096).optional() }),
  timeoutMs: 15_000,
});
/** `GET /api/fleet/:id/fs/browse?path=`: the machine's answer as it is. */
export const FsBrowseOperationResult = FsBrowseResult;

/** The largest image file whose bytes the icon picker is sent; a larger one isn't offered. */
export const PROJECT_ICON_CANDIDATE_MAX_BYTES = 512 * 1024;
/** The most bytes of images one answer carries; the best-ranked candidates come first and the rest are left out. */
export const PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
/** The most candidates one answer carries. */
export const PROJECT_ICON_CANDIDATES_MAX = 40;

/**
 * `project.icons`: the images in the project's folder that read as an icon, best first, each with its bytes, so the
 * picker shows and resizes them with no further call to the machine. Read only.
 */
export const PROJECT_ICONS_OPERATION = defineMachineOperation({
  id: "project.icons",
  whileUpdating: true,
  scopes: ["project"],
  args: z.object({}),
  timeoutMs: 30_000,
});

/** An image in the project's folder with its bytes, as a data URL (an SVG too: the picker only shows it as an image). */
export const ProjectIconCandidate = IconCandidate.extend({
  dataUrl: z.string().regex(/^data:image\/(png|jpeg|webp|gif|svg\+xml|x-icon);base64,[A-Za-z0-9+/]*={0,2}$/),
});
export type ProjectIconCandidate = z.infer<typeof ProjectIconCandidate>;

export const ProjectIconsResult = z.object({ candidates: z.array(ProjectIconCandidate) });
export type ProjectIconsResult = z.infer<typeof ProjectIconsResult>;

/** `GET /api/projects/:id/icon-candidates?machine=`: the candidates, and the machine they came from. */
export const ProjectIconCandidates = ProjectIconsResult.extend({ machineId: z.string() });
export type ProjectIconCandidates = z.infer<typeof ProjectIconCandidates>;
