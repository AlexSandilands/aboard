import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { open, readdir, readFile, stat as statFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AppError } from "../errors.ts";
import { childEnvironment, GIT_LOCATION_VARS } from "../integrations/childEnv.ts";
import { packPages, pickPage } from "../integrations/git/gitHost.ts";
import { isInside, resolvePath } from "../integrations/agents/runPolicy.ts";
import { more, pageField } from "./runRender.ts";
import { run, textResult } from "./shared.ts";
import type { WorkspaceSlice } from "./runTokens.ts";

// The workspace slice (docs/features/sail.md#folder-tools): a run's own folder served as tools, for a run that gets
// no shell (Antigravity over ACP, an isolated or untrusted Claude Code one): listing and searching files, and git
// history. Each takes structured arguments and never a command line: `git diff`, `show` and `log` take any path and
// `--output=`, so a raw command could read or write any file. Every path is resolved (symlinks and `..`) and must stay
// inside the run's folder or one of its extra folders; git runs only in the run's folder, with its paths literal and no
// refs that read as options.

/** Files a listing walks at most, so a huge folder can't hold the run up. */
const MAX_FILES = 20_000;
/** A file larger than this isn't searched. */
const MAX_SEARCH_BYTES = 1_000_000;
/** Matching lines a search returns at most. */
const MAX_MATCHES = 1_000;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

const readOnly = { readOnlyHint: true, openWorldHint: false };

/**
 * A ref or revision as the git tools take it: no option, no whitespace, no control character. Checked in a refine, not
 * a regex: a pattern goes into the tool's JSON schema, and an agent whose regex engine can't read it (agy's is Go's
 * RE2, which has no lookahead) refuses every tool of the server.
 */
const refField = z
  .string()
  .min(1)
  .max(200)
  // oxlint-disable-next-line eslint/no-control-regex -- git refuses control characters in refs, so must we
  .refine((ref) => !ref.startsWith("-") && !/[\s\x00-\x1f\x7f]/.test(ref), {
    message: "a ref, branch, commit or revision, never an option",
  });

const pathField = z
  .string()
  .min(1)
  .max(1000)
  .optional()
  .describe("A path relative to the folder you work on (or an absolute path inside a folder you may read).");

interface Folders {
  root: string;
  roots: readonly string[];
}

/** The resolved path inside one of the folders, or a refusal. */
function inside(folders: Folders, path: string | undefined, opts: { rootOnly?: boolean } = {}): string {
  if (!path) return folders.root;
  const absolute = resolvePath(isAbsolute(path) ? path : join(folders.root, path));
  const allowed = opts.rootOnly ? [folders.root] : folders.roots;
  if (!allowed.some((root) => isInside(root, absolute))) {
    throw new AppError(
      "VALIDATION",
      opts.rootOnly ? `${path} is outside the folder you work on` : `${path} is outside the folders this run may read`,
    );
  }
  return absolute;
}

/** How a path reads in results: relative to the run's folder when it is inside it. */
const shown = (folders: Folders, path: string): string => {
  const rel = relative(folders.root, path);
  return isInside(folders.root, path) ? rel.split(sep).join("/") || "." : path;
};

/**
 * git's environment: no repository but the run's folder's own. git looks for one from its working folder upwards, so a
 * folder inside a bigger checkout (a project in a monorepo, a temp folder under a home that is a repository) would
 * serve the outer repository's files through `HEAD:../…` or a whole-repo diff: the ceiling stops the search at the
 * run's folder, so such a folder is no git checkout here, except for a run on trusted input (`outerRepo`). Listing
 * and searching (`outer`) may still use the repository the folder is part of: they only ever name paths under the
 * run's folder (a literal pathspec, run from it), and git's list leaves out ignored files (node_modules, build
 * output) that a walk would wade through.
 */
function gitEnv(root: string, outer: boolean): Record<string, string> {
  const env = childEnvironment({
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...(outer ? {} : { GIT_CEILING_DIRECTORIES: dirname(root) }),
  });
  for (const key of GIT_LOCATION_VARS) delete env[key];
  return env;
}

/**
 * Runs git in the run's folder with fixed arguments, never through a shell. An exit code in `quiet` (git grep's 1 for
 * no match) is an empty answer, not a failure.
 */
function git(
  root: string,
  args: readonly string[],
  quiet: readonly number[] = [],
  opts: { outer?: boolean; literal?: boolean } = {},
): Promise<string> {
  return new Promise((resolveRun, reject) => {
    execFile(
      "git",
      // No fsmonitor (a command the checkout's config could name), no external diff or textconv drivers, paths taken
      // literally (no pathspec magic), and no index lock taken for a read.
      ["-c", "core.fsmonitor=false", ...(opts.literal === false ? [] : ["--literal-pathspecs"]), "--no-pager", ...args],
      {
        cwd: root,
        env: gitEnv(root, opts.outer ?? false),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error && quiet.includes(Number(error.code)) && !stderr.trim()) resolveRun("");
        else if (error) {
          const why = (stderr || error.message).trim().split(/\r?\n/).slice(0, 5).join("\n");
          reject(new AppError("VALIDATION", `git ${args[0]} failed: ${why}`));
        } else resolveRun(stdout);
      },
    );
  });
}

/**
 * Whether git can list `root`: it is in a work tree, its own or one it is part of, that doesn't ignore it (a home
 * folder kept as a repository that ignores `*` would list nothing). For listing and searching only; otherwise a walk.
 */
const inWorkTree = async (root: string): Promise<boolean> => {
  const tracked = await git(root, ["rev-parse", "--is-inside-work-tree"], [], { outer: true }).then(
    (out) => out.trim() === "true",
    () => false,
  );
  if (!tracked) return false;
  // check-ignore exits 0 for an ignored path and 1 for one that isn't. It takes no literal pathspecs, and its one
  // path here is fixed.
  return git(root, ["check-ignore", "-q", "--", "."], [], { outer: true, literal: false }).then(
    () => false,
    () => true,
  );
};

/** Folders a walk never goes into: version control and dependencies, which git's own list leaves out too. */
const SKIPPED = new Set([".git", "node_modules"]);

/** Every file under `dir`, skipping SKIPPED; at most MAX_FILES. Asynchronous, so a big folder doesn't hold the server. */
async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0 && out.length < MAX_FILES) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIPPED.has(entry.name)) continue;
      const path = join(current, entry.name);
      // Links aren't followed: one could lead out of the folder.
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) out.push(path);
    }
  }
  return out.sort();
}

/** The files under `dir`: git's own list (tracked and untracked, ignored ones left out) in a work tree, else a walk. */
async function filesUnder(folders: Folders, dir: string): Promise<string[]> {
  if (isInside(folders.root, dir) && (await inWorkTree(folders.root))) {
    const rel = relative(folders.root, dir) || ".";
    const out = await git(
      folders.root,
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", rel],
      [],
      { outer: true },
    );
    return [...new Set(out.split("\0").filter(Boolean))].slice(0, MAX_FILES).map((p) => join(folders.root, p));
  }
  return walk(dir);
}

/** A page of lines, numbered and with the call for the next one. */
function linesPage(head: string, lines: readonly string[], page: number, next: string, what: string): string {
  const pages = packPages([{ lines }]);
  const picked = pickPage(pages, page, what);
  return `${head}, page ${picked.page} of ${picked.pages}.\n\n${picked.text}${more(picked.page, picked.pages, next)}`;
}

/** A diff's output paged by file: a file split across pages repeats its header. */
function diffOutput(head: string, out: string, page: number, next: string): string {
  if (!out.trim()) return `${head}: no changes.`;
  const blocks: Array<{ lines: string[]; continued: string }> = [];
  for (const line of out.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff --git ") || blocks.length === 0)
      blocks.push({ lines: [], continued: `${line} (continued)` });
    blocks.at(-1)!.lines.push(line);
  }
  const picked = pickPage(packPages(blocks), page, "The diff");
  return `${head}, page ${picked.page} of ${picked.pages}.\n\n${picked.text}${more(picked.page, picked.pages, next)}`;
}

/** Whether the first bytes of a file hold a NUL: binary, not searched. */
async function isBinary(path: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const buf = Buffer.alloc(8000);
    const { bytesRead } = await file.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await file.close();
  }
}

const call = (name: string, args: Record<string, unknown>): string => {
  const parts = Object.entries(args)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${k === "page" ? "%" : JSON.stringify(v)}`);
  return `${name}(${parts.join(", ")})`;
};

/** Registers the workspace slice's tools. */
export function registerWorkspaceTools(server: McpServer, slice: WorkspaceSlice): void {
  const root = resolvePath(slice.root);
  const folders: Folders = {
    root,
    roots: [root, ...slice.readDirs.map(resolvePath)],
  };
  const extra = folders.roots.slice(1);
  const history = async (args: readonly string[]) => {
    const opts = { outer: slice.outerRepo ?? false };
    // Checked first, not left to the command to fail: outside a repository `git diff <a> <b>` compares any two files
    // on the machine (--no-index is implied), which a base or head could name.
    await git(root, ["rev-parse", "--git-dir"], [], opts).catch((error: unknown) => {
      const why = error instanceof Error ? ` (${error.message})` : "";
      throw new AppError("VALIDATION", `The folder you work on has no git repository of its own to read${why}`);
    });
    return git(root, args, [], opts);
  };
  const extraLine = extra.length > 0 ? ` You may also read these folders by absolute path: ${extra.join(", ")}.` : "";

  server.registerTool(
    "list_files",
    {
      title: "List files",
      description:
        `List the files under a folder of the checkout you work on (${root}), or under one of the other folders you ` +
        `may read; without path, the whole checkout. In a git checkout it lists tracked and untracked files and leaves ` +
        `out ignored ones.${extraLine} Read a file with your own file-reading tool, by its absolute path. Long lists ` +
        "are paged.",
      inputSchema: { path: pathField, page: pageField },
      annotations: readOnly,
    },
    ({ path, page = 1 }) =>
      run(async () => {
        const dir = inside(folders, path);
        if (!statSync(dir).isDirectory()) throw new AppError("VALIDATION", `${path} isn't a folder`);
        const files = (await filesUnder(folders, dir)).map((p) => shown(folders, p));
        if (files.length === 0) return textResult(`No files under ${shown(folders, dir)}.`);
        const cut = files.length >= MAX_FILES ? ` (the first ${MAX_FILES}; list a subfolder for the rest)` : "";
        return textResult(
          linesPage(
            `${files.length} files under ${shown(folders, dir)}${cut}`,
            files,
            page,
            call("list_files", { path, page }),
            "The list",
          ),
        );
      }),
  );

  server.registerTool(
    "search_files",
    {
      title: "Search file contents",
      description:
        "Search the text files under a folder of the checkout (or one of the other folders you may read) for a " +
        "string, and get each matching line as path:line: text. The pattern is plain text unless regex is true " +
        `(then an extended regular expression, in a git checkout only). At most ${MAX_MATCHES} matches; results are paged.`,
      inputSchema: {
        pattern: z.string().min(1).max(500).describe("What to look for."),
        regex: z.boolean().optional().describe("Read the pattern as an extended regular expression."),
        ignoreCase: z.boolean().optional().describe("Match regardless of case."),
        path: pathField,
        page: pageField,
      },
      annotations: readOnly,
    },
    ({ pattern, regex = false, ignoreCase = false, path, page = 1 }) =>
      run(async () => {
        const dir = inside(folders, path);
        let matches: string[];
        if (isInside(root, dir) && (await inWorkTree(root))) {
          const rel = relative(root, dir) || ".";
          // git grep exits 1 when nothing matches: that is an empty result, not a failure.
          const out = await git(
            root,
            [
              "grep",
              "-n",
              "-I",
              "--untracked",
              "--no-color",
              ...(ignoreCase ? ["-i"] : []),
              regex ? "-E" : "-F",
              "-e",
              pattern,
              "--",
              rel,
            ],
            [1],
            { outer: true },
          );
          matches = out.split("\n").filter(Boolean).slice(0, MAX_MATCHES);
        } else {
          if (regex) throw new AppError("VALIDATION", "regex works only in the git checkout; search plain text here");
          const needle = ignoreCase ? pattern.toLowerCase() : pattern;
          matches = [];
          for (const file of await filesUnder(folders, dir)) {
            if (matches.length >= MAX_MATCHES) break;
            try {
              if ((await statFile(file)).size > MAX_SEARCH_BYTES || (await isBinary(file))) continue;
              const text = await readFile(file, "utf8");
              text.split(/\r?\n/).forEach((line, i) => {
                if (matches.length < MAX_MATCHES && (ignoreCase ? line.toLowerCase() : line).includes(needle)) {
                  matches.push(`${shown(folders, file)}:${i + 1}:${line}`);
                }
              });
            } catch {
              // Unreadable: skipped.
            }
          }
        }
        if (matches.length === 0) return textResult(`No matches for ${JSON.stringify(pattern)}.`);
        return textResult(
          linesPage(
            `${matches.length}${matches.length >= MAX_MATCHES ? "+" : ""} matching lines`,
            matches,
            page,
            call("search_files", {
              pattern,
              regex: regex || undefined,
              ignoreCase: ignoreCase || undefined,
              path,
              page,
            }),
            "The matches",
          ),
        );
      }),
  );

  server.registerTool(
    "git_status",
    {
      title: "git status",
      description:
        "The checkout's branch and its uncommitted changes, as `git status --short --branch` prints them. Takes no arguments.",
      inputSchema: {},
      annotations: readOnly,
    },
    () =>
      run(async () => {
        const out = await history(["status", "--short", "--branch"]);
        return textResult(out.trim() || "Nothing to report.");
      }),
  );

  server.registerTool(
    "git_merge_base",
    {
      title: "git merge-base",
      description:
        "The commit where the checkout's branch forked from another, as `git merge-base <head> <base>` finds it: " +
        "diff from it with git_diff(base: <that commit>) to see only the branch's own changes.",
      inputSchema: {
        base: refField.describe("The branch it forked from, e.g. origin/main or main."),
        head: refField.optional().describe("The branch or commit to start from; HEAD by default."),
      },
      annotations: readOnly,
    },
    ({ base, head = "HEAD" }) => run(async () => textResult((await history(["merge-base", head, base])).trim())),
  );

  server.registerTool(
    "git_diff",
    {
      title: "git diff",
      description:
        "The checkout's changes as a diff, paged by file. With base and no head: from base to the files as they are " +
        "now, uncommitted changes included (`git diff <base>`). With both: between two commits. With neither: the " +
        "uncommitted changes (`git diff HEAD`). stat: true gives the summary of changed files instead. path limits " +
        "it to one file or folder.",
      inputSchema: {
        base: refField.optional().describe("The commit or branch to compare from."),
        head: refField
          .optional()
          .describe("The commit or branch to compare to; the files as they are now if left out."),
        path: pathField,
        stat: z.boolean().optional().describe("Only the summary of changed files (--stat)."),
        page: pageField,
      },
      annotations: readOnly,
    },
    ({ base, head, path, stat = false, page = 1 }) =>
      run(async () => {
        const target = path ? relative(root, inside(folders, path, { rootOnly: true })) || "." : null;
        const revs = head ? [base ?? "HEAD", head] : [base ?? "HEAD"];
        const out = await history([
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          ...(stat ? ["--stat"] : []),
          ...revs,
          "--",
          ...(target ? [target] : []),
        ]);
        const range = head ? `${revs[0]}..${head}` : `${revs[0]} to the working tree`;
        if (stat) return textResult(out.trim() || `No changes from ${range}.`);
        return textResult(
          diffOutput(`The diff from ${range}`, out, page, call("git_diff", { base, head, path, page })),
        );
      }),
  );

  server.registerTool(
    "git_log",
    {
      title: "git log",
      description:
        "The commit history, newest first, one line per commit (hash, date, author, subject). ref is where to start " +
        "(HEAD by default) or a range such as main..HEAD; path limits it to commits touching that file or folder.",
      inputSchema: {
        ref: refField.optional().describe("A branch, commit or range; HEAD by default."),
        path: pathField,
        limit: z.number().int().min(1).max(500).optional().describe("How many commits, 30 by default."),
      },
      annotations: readOnly,
    },
    ({ ref = "HEAD", path, limit = 30 }) =>
      run(async () => {
        const target = path ? relative(root, inside(folders, path, { rootOnly: true })) || "." : null;
        const out = await history([
          "log",
          "--no-color",
          "--no-decorate",
          `--max-count=${limit}`,
          "--date=short",
          "--format=%h %ad %an: %s",
          ref,
          "--",
          ...(target ? [target] : []),
        ]);
        return textResult(out.trim() || "No commits.");
      }),
  );

  server.registerTool(
    "git_show",
    {
      title: "git show",
      description:
        "One commit: its message and its diff, paged by file (`git show <ref>`). path limits the diff to one file " +
        "or folder.",
      inputSchema: {
        ref: refField.describe("The commit to show."),
        path: pathField,
        page: pageField,
      },
      annotations: readOnly,
    },
    ({ ref, path, page = 1 }) =>
      run(async () => {
        const target = path ? relative(root, inside(folders, path, { rootOnly: true })) || "." : null;
        const out = await history([
          "show",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--format=commit %H%nAuthor: %an%nDate: %ad%n%n%B",
          ref,
          "--",
          ...(target ? [target] : []),
        ]);
        return textResult(diffOutput(`Commit ${ref}`, out, page, call("git_show", { ref, path, page })));
      }),
  );
}
