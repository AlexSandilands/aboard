import { readFile } from "node:fs/promises";
import {
  FS_BROWSE_OPERATION,
  PROJECT_ICON_CANDIDATE_MAX_BYTES,
  PROJECT_ICON_CANDIDATES_MAX,
  PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES,
  PROJECT_ICONS_OPERATION,
  type FsBrowseResult,
  type ProjectIconCandidate,
  type ProjectIconsResult,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { browseDirectory, browsedFolder } from "../../fs.ts";
import { findIconCandidatesCached, resolveIconFile } from "../../projectIcons.ts";
import { defaultRunGit, stoppableGit, type RunGit } from "../../integrations/backup/backup.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";
import { checkoutRepository, shortenHome } from "./projectFolders.ts";
import { didntOpen, folderGate, asksBeyond, type FolderGate } from "./folderReads.ts";
import { insideRepository, withRepositories } from "./folderRepositories.ts";

// The machine's side of the board's folder and icon pickers (docs/features/fleet.md#projects-on-a-machine): Cortex has
// no disk of the user's, so it asks the machine the user picked for its folders, or for the images in a project's
// folder there, with their bytes, which the board then keeps with the project.

/** The images in `root` the icon picker offers, best first, each with its bytes, within the caps. */
export async function iconCandidatesWithBytes(
  root: string,
  runGit: RunGit = defaultRunGit,
  signal?: AbortSignal,
): Promise<ProjectIconCandidate[]> {
  const found: ProjectIconCandidate[] = [];
  let total = 0;
  for (const candidate of await findIconCandidatesCached(root, runGit, signal)) {
    if (found.length >= PROJECT_ICON_CANDIDATES_MAX) break;
    if (candidate.bytes > PROJECT_ICON_CANDIDATE_MAX_BYTES) continue;
    if (total + candidate.bytes > PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES) break;
    // Only a file the scan listed, whose real path is still inside the folder: a link can't send anything else.
    const file = await resolveIconFile(root, candidate.path, runGit, signal);
    if (!file) continue;
    let bytes: Buffer;
    try {
      bytes = await readFile(file.absolutePath);
    } catch {
      continue;
    }
    // Read again, so a file that grew since the scan is still held to the caps.
    if (bytes.length === 0 || bytes.length > PROJECT_ICON_CANDIDATE_MAX_BYTES) continue;
    if (total + bytes.length > PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES) break;
    total += bytes.length;
    found.push({
      ...candidate,
      bytes: bytes.length,
      dataUrl: `data:${file.contentType};base64,${bytes.toString("base64")}`,
    });
  }
  return found;
}

export function folderOperations(deps: {
  runGit: RunGit;
  platform?: NodeJS.Platform;
  /** Opens a folder before it is read; the runner's own unless a test sets it. */
  gate?: FolderGate;
}): MachineOperation[] {
  const platform = deps.platform ?? process.platform;
  return [
    defineOperation({
      spec: FS_BROWSE_OPERATION,
      // `cwd` is the home folder of the user the runner runs as: where an empty path and `~` start.
      run: async ({ args, cwd, signal }): Promise<FsBrowseResult> => {
        const folder = browsedFolder(args.path, platform, cwd);
        const waitsFor = folder === null ? null : await (deps.gate ?? folderGate)(folder);
        if (folder !== null && waitsFor !== null) {
          throw new AppError(
            "VALIDATION",
            didntOpen(folder, waitsFor, (path) => shortenHome(path, cwd), platform),
          );
        }
        const { links, ...listing } = browseDirectory(args.path, platform, cwd);
        const leaveClosed = (path: string) => asksBeyond(listing.path, path, cwd, platform);
        // A folder git can't read is still one to pick.
        const repository = await checkoutRepository(listing.path, stoppableGit(deps.runGit, signal)).catch(() => null);
        return {
          ...listing,
          repository,
          git: insideRepository(listing.path),
          entries: await withRepositories({ ...listing, links }, { signal, leaveClosed }),
        };
      },
    }),
    defineOperation({
      spec: PROJECT_ICONS_OPERATION,
      run: async ({ cwd, signal }): Promise<ProjectIconsResult> => ({
        candidates: await iconCandidatesWithBytes(cwd, deps.runGit, signal),
      }),
    }),
  ];
}
