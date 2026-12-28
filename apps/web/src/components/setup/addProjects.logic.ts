// The projects a new board gets, several at once: folders ticked in a machine's list, or repository addresses where this
// browser has no folders to list (docs/features/setup-guide.md#the-steps).
import type { CreateProjectInput, FsBrowseResult, Project } from "@repo/contracts";
import { type ProjectFromText, projectFromGitHub, projectFromGitUrl } from "../command/addProject.logic";

type OnBoard = Pick<Project, "title" | "repository"> & { onMachine?: Project["onMachine"] };

export interface FolderRow {
  name: string;
  path: string;
  repository: string | null;
  /** Null where the machine is too old to say. */
  git: boolean | null;
  /** The project it is on the board already; null when it is none. */
  project: string | null;
}

/** Where people keep their code, by the usual names, the more telling first. */
const CODE_FOLDERS = [
  "code",
  "projects",
  "repos",
  "repositories",
  "dev",
  "development",
  "developer",
  "src",
  "git",
  "work",
];

/** The folder the list opens on: one in the home folder that sounds like code, else the home folder itself. */
export function startFolder(home: FsBrowseResult): string {
  const named = (name: string) => home.entries.find((entry) => entry.name.toLowerCase() === name);
  return CODE_FOLDERS.map(named).find(Boolean)?.fullPath ?? home.path;
}

const trimmed = (path: string) => path.replace(/[\\/]+$/, "").toLowerCase();

/** The folders in a listing, repositories first, each with the project it is already. */
export function folderRows(listing: FsBrowseResult, machineId: string, projects: readonly OnBoard[]): FolderRow[] {
  const projectOf = (path: string, repository: string | null) =>
    projects.find(
      (p) =>
        (repository !== null && p.repository === repository) ||
        (p.onMachine?.machineId === machineId && trimmed(p.onMachine.folder) === trimmed(path)),
    )?.title ?? null;
  const row = (name: string, path: string, repository: string | null, git: boolean | null): FolderRow => ({
    name,
    path,
    repository,
    git,
    project: projectOf(path, repository),
  });
  const inside = listing.entries.map((entry) =>
    row(entry.name, entry.fullPath, entry.repository ?? null, entry.git ?? null),
  );
  const rows = [...inside.filter((r) => r.git), ...inside.filter((r) => !r.git)];
  // Somebody who opened the project's own folder means it, not the folders in it.
  if (listing.repository) {
    rows.unshift(row(folderName(listing.path), listing.path, listing.repository, true));
  }
  return rows;
}

/** The last part of a path, as a folder's project is named. */
export const folderName = (path: string): string => /([^\\/]+)[\\/]*$/.exec(path)?.[1] ?? path;

/** The rows a search leaves, by name or address. */
export function searchRows(rows: readonly FolderRow[], query: string): FolderRow[] {
  const wanted = query.trim().toLowerCase();
  return rows.filter((r) => `${r.name} ${r.repository ?? ""}`.toLowerCase().includes(wanted));
}

/** The line under a folder's name. `sail`: what Sail does with one that has no repository matters. */
export function folderLine(row: FolderRow, sail: boolean): string {
  const plain = sail && row.git === false ? ". Sail works in the folder itself, one task at a time" : "";
  if (row.project !== null) return `Added already${plain}`;
  if (row.repository !== null) return row.repository;
  return row.git === null ? row.path : row.git ? "Git repository" : `No git repository${plain}`;
}

/** One project to add, and what it is called until it is there. */
export interface ToAdd {
  name: string;
  input: CreateProjectInput;
}

export const folderToAdd = (machineId: string, path: string): ToAdd => ({
  name: folderName(path),
  input: { onMachine: { machineId, folder: path } },
});

export interface AddressLines {
  add: ToAdd[];
  /** Those that are on the board already, by project title. */
  there: string[];
  /** The lines that aren't an address. */
  wrong: string[];
}

/** What was typed, one address a line: `owner/repo` is GitHub's, and anything else as git or a host's website writes it. */
export function readAddresses(text: string, projects: readonly OnBoard[]): AddressLines {
  const read: AddressLines = { add: [], there: [], wrong: [] };
  const seen = new Set<string>();
  for (const line of text.split(/[\s,]+/).filter(Boolean)) {
    const github: ProjectFromText<{ repository: string }> = projectFromGitHub(line);
    const found = github.ok ? github : projectFromGitUrl(line);
    if (!found.ok) {
      read.wrong.push(line);
      continue;
    }
    const { repository } = found.input;
    if (seen.has(repository)) continue;
    seen.add(repository);
    const project = projects.find((p) => p.repository === repository);
    if (project) read.there.push(project.title);
    else read.add.push({ name: repository.split("/").at(-1)!, input: { repository } });
  }
  return read;
}

/**
 * The lines to call wrong now. The last one may still be being typed, so it isn't one yet, unless the user `left` the box:
 * to press the button too, so nothing that was pasted is passed over in silence.
 */
export function wrongToSay(text: string, wrong: readonly string[], left: boolean): readonly string[] {
  if (left || /[\s,]$/.test(text)) return wrong;
  const last = text.split(/[\s,]+/).at(-1);
  return wrong.at(-1) === last ? wrong.slice(0, -1) : wrong;
}

/** Whether the step is over once its projects were added: nothing failed, and nothing typed was left out. */
export const allAdded = (failed: readonly unknown[], wrong: readonly string[]): boolean =>
  failed.length === 0 && wrong.length === 0;

/** The step's button: what it adds, by name while it is one. */
export function addLabel(names: readonly string[]): string {
  if (names.length === 0) return "Add projects";
  return names.length === 1 ? `Add ${names[0]}` : `Add ${names.length} projects`;
}
