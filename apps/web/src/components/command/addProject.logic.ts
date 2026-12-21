// Add project in the command palette: the Sources it offers, after T3 Code's (MIT, see NOTICE), and what each form adds.
import { repositoryAddressOf } from "@repo/contracts";

/**
 * Whether this browser may browse folders on disk to add one: it was let in for being on the board's own computer
 * (`local` sign-in), or it is the desktop app and its computer is one of the board's machines. A browser on a remote
 * board has no folders of its own to offer.
 */
export function canBrowseFolders(input: {
  local: boolean | undefined;
  thisComputer: string | null;
  machines: ReadonlyArray<{ instanceId: string | null }> | undefined;
}): boolean {
  if (input.local === true) return true;
  const { thisComputer } = input;
  return thisComputer !== null && (input.machines ?? []).some((machine) => machine.instanceId === thisComputer);
}

export type AddProjectSourceKind = "new-name" | "local-folder" | "git-url" | "github-repo";

export interface AddProjectSource {
  kind: AddProjectSourceKind;
  title: string;
  description: string;
  searchTerms: string[];
}

/** The Sources rows of Add project, in order; the local folder only where this browser can browse folders. */
export function addProjectSources(canBrowse: boolean): AddProjectSource[] {
  const rows: (AddProjectSource | null)[] = [
    {
      kind: "new-name",
      title: "New project",
      description: "Start from a name",
      searchTerms: ["name", "empty", "blank"],
    },
    canBrowse
      ? {
          kind: "local-folder",
          title: "Local folder",
          description: "Browse a folder on disk",
          searchTerms: ["folder", "path", "directory", "disk", "local"],
        }
      : null,
    {
      kind: "git-url",
      title: "Git URL",
      description: "Add by any repository address",
      searchTerms: ["git", "url", "repository", "address", "remote", "gitlab"],
    },
    {
      kind: "github-repo",
      title: "GitHub repository",
      description: "Add by owner/repo, as github.com/owner/repo",
      searchTerms: ["github", "owner", "repo", "repository"],
    },
  ];
  return rows.filter((row) => row !== null);
}

export type ProjectFromText<T> = { ok: true; input: T } | { ok: false; reason: string };

/** The New project form: a project of that name. Null while nothing is typed. */
export function projectFromName(query: string): { title: string } | null {
  const title = query.trim();
  return title ? { title } : null;
}

/** The Git URL form: any repository address, in any form git or a host's website gives it. */
export function projectFromGitUrl(query: string): ProjectFromText<{ repository: string }> {
  const text = query.trim();
  if (!text) return { ok: false, reason: "Type a repository address" };
  const repository = repositoryAddressOf(text);
  return repository ? { ok: true, input: { repository } } : { ok: false, reason: "Not a repository address" };
}

// A GitHub owner has no dot, so `github.com/acme` or `gitlab.com/app` is read as an address, never as an owner/repo.
const OWNER_REPO = /^[a-z\d-]+\/[\w.-]+$/i;

/** The GitHub repository form: `owner/repo`, or a GitHub address pasted in, saved as `github.com/owner/repo`. */
export function projectFromGitHub(query: string): ProjectFromText<{ repository: string }> {
  const text = query.trim().replace(/\/+$/, "");
  if (!text) return { ok: false, reason: "Type owner/repo" };
  const repository = repositoryAddressOf(OWNER_REPO.test(text) ? `github.com/${text}` : text);
  return repository?.startsWith("github.com/")
    ? { ok: true, input: { repository } }
    : { ok: false, reason: "Type owner/repo, like acme/app" };
}
