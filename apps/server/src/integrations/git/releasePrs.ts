import { isOfRepository, lastMergeInto, type TaskLink } from "@repo/contracts";
import { GITHUB_ACTOR } from "../../services/links.ts";
import type { Services } from "../../services/types.ts";
import { messageOf } from "../util.ts";
import type { GitHost } from "./gitHost.ts";
import type { PollLogger, RefPrLink } from "./prPoller.ts";
import { WARM_INTERVAL_MS } from "./prPolling.ts";

/**
 * Links the pull request that came after a closed one from an epic's branch that existed already, or after one that merged
 * before the last of the epic's work went in. The epic is Done when that one merges, and nothing else may ever look for
 * it: Merge ready PRs opens none after its own was closed on purpose, and does nothing where it is off. Run with each
 * poll over the links it covers; an epic with such a one is asked about at the warm interval until it is Done. One that
 * merged with all the epic's work comes first, also while a later release is open: that one says nothing of this epic any
 * more.
 */
export function createReleaseFinder(deps: {
  services: () => Pick<Services, "tasks" | "projects" | "links">;
  log?: PollLogger;
}): (links: readonly { link: RefPrLink; host: GitHost }[], now: number) => Promise<void> {
  const askedAt = new Map<string, number>();

  const findFor = async (ended: RefPrLink, host: GitHost): Promise<void> => {
    const { tasks, projects, links } = deps.services();
    const branch = ended.snapshot!.headRef!;
    const { repository } = projects.get(tasks.summary(ended.taskId).projectId);
    if (!repository || !isOfRepository(ended.ref, repository)) return;
    const ofProject = (l: TaskLink): l is RefPrLink =>
      l.kind === "pr" && l.ref !== null && isOfRepository(l.ref, repository);
    /** The epic while it waits for its branch to be released, else null. */
    const waiting = () => {
      const epic = tasks.summary(ended.taskId);
      if (epic.kind !== "epic" || epic.status === "done" || epic.archivedAt !== null) return null;
      if (!epic.integrationBranchAdopted || epic.integrationBranch !== branch) return null;
      return epic;
    };
    const epic = waiting();
    if (!epic) return;
    const at = { host: ended.ref.host, repo: ended.ref.repo };
    const work = tasks
      .summaries({ projectId: epic.projectId, includeArchived: true })
      .filter((t) => t.parent?.id === epic.id)
      .flatMap((t) => t.links.filter(ofProject));
    // One that merged before the last of the epic's work went in is an earlier release.
    const lastIn = lastMergeInto(branch, work);
    const releases = lastIn
      ? (await host.mergesOf(at, branch)).filter((m) => Date.parse(m.mergedAt) >= Date.parse(lastIn))
      : [];
    const linked = (url: string) => epic.links.some((l) => l.url === url);
    // The epic has the one that took its work so far, and waits for tasks still open, or for the next read of it.
    if (releases.some((m) => linked(m.url))) return;
    let found = releases.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt))[0]?.url;
    if (!found) {
      const openAlready = epic.links.some(
        (l) =>
          ofProject(l) &&
          l.snapshot?.headRef === branch &&
          l.snapshot.baseRef === l.snapshot.defaultBranch &&
          !l.snapshot.isCrossRepository &&
          (l.snapshot.state === "open" || l.snapshot.state === "draft"),
      );
      if (!openAlready) found = (await host.openPrFrom(at, branch))?.url;
    }
    // The epic's delivery may have changed, or one may have been linked, while the host was asked.
    if (found && !linked(found) && waiting()) links.add(epic.id, { value: found }, GITHUB_ACTOR);
  };

  return async (links, now) => {
    const ended = new Map<string, { link: RefPrLink; host: GitHost }>();
    // Every finished task has a merged one, so those are told apart here, with one read of a short column: an epic whose
    // tasks are all done waits there.
    const waiting = new Set(
      deps
        .services()
        .tasks.summaries({ status: "review" })
        .flatMap((t) => (t.kind === "epic" && t.integrationBranchAdopted ? [t.id] : [])),
    );
    for (const each of links) {
      const { snapshot, taskId, ref } = each.link;
      if (snapshot?.state !== "closed" && !(snapshot?.state === "merged" && waiting.has(taskId))) continue;
      if (!snapshot.headRef || snapshot.isCrossRepository) continue;
      if (snapshot.baseRef !== snapshot.defaultBranch) continue;
      // Another repository's may be from a branch of the same name: it mustn't stand in for the project's own.
      ended.set([taskId, ref.host, ref.repo.toLowerCase(), snapshot.headRef].join("\n"), each);
    }
    for (const key of askedAt.keys()) if (!ended.has(key)) askedAt.delete(key);
    for (const [key, { link, host }] of ended) {
      if (now - (askedAt.get(key) ?? -Infinity) < WARM_INTERVAL_MS || host.pollBudgetLow(link.ref.host)) continue;
      askedAt.set(key, now);
      try {
        await findFor(link, host);
      } catch (error) {
        deps.log?.debug?.(`[git] couldn't look for what came after ${link.url}: ${messageOf(error)}`);
      }
    }
  };
}
