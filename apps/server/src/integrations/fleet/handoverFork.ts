import { classifyLink, type HandOverRequest, type WorkingBranch } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { defaultBranchOf } from "../../sail/worktrees.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import type { GitHosts } from "../gitHosts.ts";
import { logInfo, messageOf, type Logger } from "../util.ts";

// The fresh branch a machine starts another machine's task from (docs/features/fleet.md#handover-branches): made on
// origin at what was pushed of the old branch. The old branch is never written to: its machine may come back with
// commits of its own, which go there.

/** Names tried before giving up: a task passed back and forth takes a new one each time. */
const MAX_NAMES = 50;

/** A machine's name as a branch can hold it: `Alex's laptop` is `alexs-laptop`. */
export const branchSlug = (name: string): string =>
  name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "machine";

/**
 * Forks the first of `branches` that origin has, as it is there now. The others are retired with it, but for `kept`: a
 * further pull request's, which is the task's still. With none on origin the working branch has no
 * name: the next agent makes one from the task's usual base. The fork is made at the furthest of the branches that goes
 * on from that one: a session works on a branch of its own, so its last commits may only be there. Throws CONFLICT when origin can't be asked or refuses the
 * new branch, so the task stays where it is.
 */
export async function forkBranch(input: {
  runGit: RunGit;
  root: string;
  /** Likeliest first. */
  branches: readonly string[];
  /** The default branch: a base, not the task's work. */
  never: readonly string[];
  kept?: readonly string[];
  /** What the task's merged pull requests ended at: a branch at one of them is retired, not gone on from. */
  mergedHeads?: readonly string[];
  machineName: string;
}): Promise<WorkingBranch> {
  const { runGit, root, machineName } = input;
  const git = async (what: string, args: string[]) => {
    let result;
    try {
      result = await runGit(args, root);
    } catch (error) {
      throw new AppError("CONFLICT", `${machineName} couldn't ${what}: ${String(error)}`);
    }
    if (result.code === 0) return result.stdout;
    const why = (result.stderr || result.stdout).trim().split("\n").at(-1)?.slice(0, 300);
    throw new AppError("CONFLICT", `${machineName} couldn't ${what}: ${why || "git failed"}`);
  };
  const branches = [...new Set(input.branches)].filter((name) => name && !input.never.includes(name));
  const retired = branches.filter((name) => !input.kept?.includes(name));
  const none: WorkingBranch = { name: null, from: null, base: null, retired };
  if (branches.length === 0) return none;

  const onOrigin = new Map(
    (await git("read origin's branches", ["ls-remote", "--heads", "origin"])).split("\n").flatMap((line) => {
      const [sha, ref] = line.trim().split(/\s+/);
      return sha && ref?.startsWith("refs/heads/") ? [[ref.slice("refs/heads/".length), sha] as const] : [];
    }),
  );
  // An open pull request's branch is gone on from all the same: what merged may have gone somewhere else.
  const mergedAt = (name: string) => !input.kept?.includes(name) && input.mergedHeads?.includes(onOrigin.get(name)!);
  const from = branches.find((name) => onOrigin.has(name) && !mergedAt(name));
  if (!from) return none;
  let base = onOrigin.get(from)!;
  const further = branches.filter((name) => name !== from && onOrigin.has(name) && !input.kept?.includes(name));
  const refs = [from, ...further].map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`);
  await git(`fetch ${from}`, ["fetch", "--quiet", "origin", ...refs]);
  for (const name of further) {
    const tip = onOrigin.get(name)!;
    const ahead = await runGit(["merge-base", "--is-ancestor", base, tip], root).catch(() => null);
    if (ahead?.code === 0) base = tip;
  }
  for (let n = 1; n <= MAX_NAMES; n++) {
    const name = `${from}-${branchSlug(machineName)}${n === 1 ? "" : `-${n}`}`;
    if (onOrigin.has(name)) continue;
    const local = await runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], root).catch(() => null);
    if (local?.code === 0) continue;
    // Plain: should someone make the branch in between, origin refuses rather than move theirs.
    await git(`push the new branch ${name}`, ["push", "--no-verify", "origin", `${base}:refs/heads/${name}`]);
    return { name, from, base, retired: branches.filter((b) => b === from || retired.includes(b)) };
  }
  throw new AppError("CONFLICT", `${machineName} found no free name for a new branch from ${from}`);
}

/** Who writes what a machine does as it takes a task over, in the Logbook. */
const TAKE_OVER_ACTOR = "board";

export interface TakeOver {
  /** The branch to go on on, made on origin; null for a hand-over that isn't from another machine. */
  branch(request: HandOverRequest, root: string | null, machineName: string): Promise<WorkingBranch | null>;
  /**
   * Once the task is held here: records the branch, and opens a pull request from it in the place of the one the task had
   * open from the old one, once the board has the task here too. Never throws: a pull request that couldn't be opened is noted for the next agent to open.
   */
  taken(request: HandOverRequest, branch: WorkingBranch): Promise<void>;
}

export function createTakeOver(deps: {
  services: () => Pick<Services, "workingCopies" | "links" | "tasks">;
  runGit: RunGit;
  hosts: Pick<GitHosts, "resolve">;
  log?: Logger;
}): TakeOver {
  const log = deps.log ?? console;
  return {
    async branch({ fork }, root, machineName) {
      if (!fork) return null;
      const kept = fork.pullRequests.map((pr) => pr.branch);
      if (!root) return { name: null, from: null, base: null, retired: fork.branches.filter((b) => !kept.includes(b)) };
      const defaultBranch = await defaultBranchOf(deps.runGit, root).catch(() => null);
      // The board leaves an epic's integration branch out itself.
      const never = defaultBranch ? [defaultBranch] : [];
      const made = await forkBranch({
        runGit: deps.runGit,
        root,
        branches: fork.branches,
        never,
        kept,
        mergedHeads: fork.mergedHeads,
        machineName,
      });
      logInfo(
        log,
        "fleet",
        made.name
          ? `forked ${made.name} from ${made.from} at ${made.base?.slice(0, 7)} for a task of ${fork.from}'s`
          : `nothing of ${fork.from}'s task was on origin to fork from`,
      );
      return made;
    },

    async taken({ identity, fork }, branch) {
      if (!fork) return;
      const s = deps.services();
      let logged: number;
      try {
        logged = s.workingCopies.forked(identity.id, branch, fork);
      } catch (error) {
        log.warn(`[fleet] couldn't record the branch ${branch.name ?? "(none)"}: ${messageOf(error)}`);
        return;
      }
      const replaced = fork.pullRequests.filter((pr) => pr.branch === branch.from);
      if (!branch.name || replaced.length === 0) return;
      // A hand-over the board calls off has the copy given up before its log is read on: no pull request is left over.
      await s.workingCopies.read(logged);
      const held = () => s.workingCopies.role(identity.id) === "held";
      for (const { url } of replaced) {
        // Taken back meanwhile: whoever has the task now sees to its pull request.
        if (!held()) return;
        try {
          const old = classifyLink(url);
          const ref = old?.kind === "pr" ? old.ref : null;
          const host = ref ? await deps.hosts.resolve(ref.host) : null;
          if (!ref || !host) throw new Error("no git host here serves it");
          const opened = await host.continuePr(ref, branch.name);
          if (!held()) return;
          s.links.add(identity.id, { value: opened.url }, TAKE_OVER_ACTOR);
        } catch (error) {
          log.warn(`[fleet] couldn't open a pull request in the place of ${url}: ${messageOf(error)}`);
          if (!held()) return;
          const why = messageOf(error).replace(/[.\s]+$/, "");
          const note = `No pull request could be opened from ${branch.name} in the place of ${url} (${why}). Open one from ${branch.name} and link it; leave the old one as it is.`;
          try {
            s.tasks.addNote(identity.id, note, TAKE_OVER_ACTOR);
          } catch (noteError) {
            log.warn(`[fleet] couldn't note that: ${messageOf(noteError)}`);
          }
        }
      }
    },
  };
}
