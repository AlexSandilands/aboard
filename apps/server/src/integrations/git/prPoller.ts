import { checksWait, type PrSnapshot, type TaskLink } from "@repo/contracts";
import type { LinksService, SettingsService, TasksService } from "../../services/types.ts";
import { isHostWideError, toAppError, type GitHost } from "./gitHost.ts";
import type { GitHosts } from "./gitHosts.ts";
import {
  AFTER_MERGE_READS_MS,
  isOlderThan,
  PANEL_OPEN_TTL_MS,
  PANEL_REFRESH_AGE_MS,
  POLL_TICK_MS,
  prIsDue,
  prTier,
  sharesBase,
  WARM_INTERVAL_MS,
} from "./prPolling.ts";
import { mapWithConcurrency, messageOf, type Logger } from "../util.ts";
import { track } from "../loopMonitor.ts";

// The PR poller, on any git host: which PR links are due (prPolling.ts), batching them per host and repository, backing
// off a PR or a host that failed, and never reading one link twice at once. Each host reads its PRs with readSnapshots.

/** Requests in flight at once, polite to a host's secondary limits. */
const POLL_CONCURRENCY = 4;
/** PRs per read; GitHub caps a query's cost, and a large check list is costly. */
const BATCH_SIZE = 25;

/** The poller's `debug` line is optional so a logger that only warns still fits. */
export type PollLogger = Logger & Partial<Pick<Console, "debug">>;

export interface PrPollerServices {
  links: Pick<LinksService, "listByKind" | "get" | "setSnapshot" | "readStamp">;
  settings: Pick<SettingsService, "get">;
  tasks: Pick<TasksService, "summary">;
}

type PrLink = Extract<TaskLink, { kind: "pr" }>;
export type RefPrLink = PrLink & { ref: NonNullable<PrLink["ref"]> };

export interface PrPoller {
  /**
   * One poll over the PR links that are due: hot ones every 20 s, warm every 2 minutes, merged or closed every 30
   * (`prIsDue`). No-op when polling is off or no host's CLI is signed in. `now` is for tests. Once started, a PR any
   * read finds just merged has the others into its base read soon after (AFTER_MERGE_READS_MS).
   */
  pollAll(now?: number): Promise<void>;
  /**
   * A task's panel is open: reads its PR links now when the last read is older than 15 s, and polls them hot while
   * the panel keeps asking. No-op when polling is off or no host's CLI is signed in.
   */
  viewTask(taskId: string): Promise<void>;
  /** Reads a PR link that was just added, so it shows its state now rather than at the next poll. Never throws. */
  pollLink(linkId: string): Promise<void>;
  /** Fetches one PR link now. Returns false when no git host serves it. Throws AppError on failure. */
  refresh(link: TaskLink): Promise<boolean>;
  /** Reads a PR link again and stores it, after a merge; with `quiet` a failure is logged, not thrown. */
  reread(link: RefPrLink, opts?: { quiet?: boolean }): Promise<void>;
  start(): void;
  stop(): void;
}

export function createPrPoller(deps: {
  services: () => PrPollerServices;
  hosts: GitHosts;
  /**
   * Asks Sail to look again after a read it may be waiting for that changes nothing on the board, so no event tells it:
   * one after a merge, or the one that shows a repository with no CI still has no checks.
   */
  wakeSail?: () => void;
  /** Run with each poll over all the links it covers, due or not (releasePrs.ts). */
  findReleases?: (links: readonly { link: RefPrLink; host: GitHost }[], now: number) => Promise<void>;
  log?: PollLogger;
}): PrPoller {
  const { hosts } = deps;
  const log: PollLogger = deps.log ?? console;
  let polling = false;
  /** How many PRs the last logged poll covered, so a run of polls over the same PRs logs once. */
  let lastPollCount = -1;
  const timers: NodeJS.Timeout[] = [];
  let started = false;
  /** Last error logged per link (or host), so a persistent failure is logged once. */
  const loggedErrors = new Map<string, string>();
  /** When each task's panel last asked for its PRs, so they're polled hot while it's open. */
  const viewedAt = new Map<string, number>();
  /**
   * When a link, or a host (`host:<name>`), last failed. The poller looks every 20 s, so a PR the host can't find or a
   * host that refused (a rate limit) is left alone for the warm interval rather than asked again each tick.
   */
  const failedAt = new Map<string, number>();
  const backedOff = (key: string, now: number): boolean => now - (failedAt.get(key) ?? -Infinity) < WARM_INTERVAL_MS;

  /** The tag a host's log lines carry: its kind, as `[github]`. */
  const tag = (host: GitHost | null) => `[${host?.kind ?? "git"}]`;

  const logOnce = (host: GitHost | null, key: string, label: string, message: string) => {
    if (loggedErrors.get(key) === message) return;
    loggedErrors.set(key, message);
    log.warn(`${tag(host)} ${label}: ${message}`);
  };

  /**
   * The snapshots with when the branch each PR merged into has itself merged into the default branch, which ends its
   * task's "on <branch>" mark (contracts' `codeBranch`). Asked once per branch, and not again for a PR it is known of.
   * A branch the board made for the task's own epic is left out: the epic's pull request says when that merged. A failed
   * read is the next one's.
   */
  const withReachedDefault = async (
    host: GitHost,
    at: { host: string; repo: string },
    read: readonly { link: RefPrLink; snapshot: PrSnapshot }[],
  ): Promise<{ link: RefPrLink; snapshot: PrSnapshot }[]> => {
    const epicBranchOf = (taskId: string): string | null => {
      try {
        const { integrationBranch, integrationBranchAdopted } = deps.services().tasks.summary(taskId);
        return integrationBranchAdopted ? null : integrationBranch;
      } catch {
        // Deleted while its pull request was read: there is no mark to end.
        return null;
      }
    };
    const asked = new Map<string, ReturnType<GitHost["mergesOf"]>>();
    const mergesOf = (branch: string): ReturnType<GitHost["mergesOf"]> => {
      const merges =
        asked.get(branch) ??
        host.mergesOf(at, branch).catch((error: unknown) => {
          log.debug?.(`${tag(host)} couldn't read what ${branch} merged into: ${messageOf(error)}`);
          return [];
        });
      asked.set(branch, merges);
      return merges;
    };
    return Promise.all(
      read.map(async ({ link, snapshot }) => {
        const { state, baseRef, defaultBranch, mergedAt } = snapshot;
        if (state !== "merged" || !baseRef || !defaultBranch || !mergedAt) return { link, snapshot };
        if (baseRef === defaultBranch || baseRef === epicBranchOf(link.taskId)) return { link, snapshot };
        const known = link.snapshot?.reachedDefaultAt;
        const times = known ? [] : (await mergesOf(baseRef)).map((m) => m.mergedAt);
        const later = times.filter((m) => Date.parse(m) >= Date.parse(mergedAt));
        const reached = known ?? later.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
        return { link, snapshot: reached ? { ...snapshot, reachedDefaultAt: reached } : snapshot };
      }),
    );
  };

  /** The next read after a merge, by the repository and base it went into, and the branches merged there since. */
  const afterMerge = new Map<string, { timer: NodeJS.Timeout; heads: ReadonlySet<string> }>();

  /**
   * Reads the other open PRs into the base `merged` went into soon, and again while the host doesn't know whether they
   * merge cleanly (AFTER_MERGE_READS_MS), with the ones stacked on it. A merge into the same base meanwhile starts it
   * over for both, so a run of merges costs no more than the last one's reads. One being read as its turn comes is read
   * once that ends: that read may have begun before the merge, and says nothing of what came of it.
   */
  const readAfterMerge = (merged: RefPrLink) => {
    if (!started) return;
    const key = `${merged.ref.host}\n${merged.ref.repo.toLowerCase()}\n${merged.snapshot?.baseRef ?? ""}`;
    const heads = new Set(afterMerge.get(key)?.heads);
    if (merged.snapshot?.headRef) heads.add(merged.snapshot.headRef);
    const readIn = (step: number) => {
      clearTimeout(afterMerge.get(key)?.timer);
      afterMerge.delete(key);
      if (step >= AFTER_MERGE_READS_MS.length) return;
      const timer = setTimeout(() => void read(step), AFTER_MERGE_READS_MS[step]);
      timer.unref();
      afterMerge.set(key, { timer, heads });
    };
    const read = async (step: number) => {
      const mine = afterMerge.get(key);
      // Another merge may start it over while this one reads, and the poller may stop.
      const current = () => afterMerge.get(key) === mine;
      const done = () => {
        if (current()) afterMerge.delete(key);
      };
      const unknown = (l: { link: RefPrLink }) => l.link.snapshot?.mergeable === "unknown";
      try {
        const others = async () =>
          ((await pollableLinks(Date.now())) ?? []).filter((l) => sharesBase(l.link, merged, heads));
        const wanted = async () => (await others()).filter((l) => step === 0 || unknown(l));
        const due = await wanted();
        // A host whose allowance runs low keeps it for its hot PRs, as in pollAll.
        if (due.length === 0 || due[0]!.host.pollBudgetLow(merged.ref.host)) return done();
        const busy = new Set(due.map((l) => l.link.id).filter((id) => inFlight.has(id)));
        const free = due.filter((l) => !busy.has(l.link.id));
        const readBusy = async () => {
          await Promise.all([...busy].map(readEnds));
          // Another merge meanwhile reads them all itself.
          if (!current()) return;
          // As that read left them. One being read again by now is so since the merge, which is as good.
          const again = (await wanted()).filter((l) => busy.has(l.link.id));
          await pollLinks(again);
          await Promise.all(again.map((l) => readEnds(l.link.id)));
          deps.wakeSail?.();
        };
        const readFree = async () => {
          await pollLinks(free);
          deps.wakeSail?.();
        };
        await Promise.all([...(free.length > 0 ? [readFree()] : []), ...(busy.size > 0 ? [readBusy()] : [])]);
        const more = (await others()).some(unknown);
        if (more && current()) readIn(step + 1);
        else done();
      } catch (error) {
        done();
        log.warn(`[git] couldn't read the other PRs after a merge: ${messageOf(error)}`);
      }
    };
    readIn(0);
  };

  /**
   * Stores what a read of a link said, and does what follows from it. `readAt` is when it was asked (`links.readStamp`):
   * batches and direct reads (`readOne`) of a PR can overlap, and one asked before the one stored already is dropped,
   * however late it comes back, or its `unknown` would replace the answer the reads after a merge ended on.
   */
  const store = (link: RefPrLink, snapshot: PrSnapshot, readAt: string): void => {
    const { links } = deps.services();
    links.setSnapshot(link.id, snapshot, { readAt });
    const now = Date.now();
    const before = link.snapshot;
    if (snapshot.state === "merged" && before && before.state !== "merged") readAfterMerge({ ...link, snapshot });
    if (checksWait(link, now) === null) return;
    const after = links.get(link.id);
    if (after.kind === "pr" && checksWait(after, now) === null) deps.wakeSail?.();
  };

  /** Reads one batch of a repo's PRs and stores what came back. Per-PR failures are logged. */
  const pollBatch = async (host: GitHost, name: string, repo: string, links: readonly RefPrLink[]): Promise<void> => {
    const readAt = deps.services().links.readStamp();
    const results = await host.readSnapshots(
      name,
      repo,
      links.map((l) => l.ref.number),
    );
    const read: { link: RefPrLink; snapshot: PrSnapshot }[] = [];
    links.forEach((link, i) => {
      const result = results[i];
      if (result && !("error" in result)) {
        read.push({ link, snapshot: result });
        return;
      }
      failedAt.set(link.id, Date.now());
      logOnce(host, link.id, link.url, result?.error ?? "PR not found");
    });
    for (const { link, snapshot } of await withReachedDefault(host, { host: name, repo }, read)) {
      store(link, snapshot, readAt);
      loggedErrors.delete(link.id);
      failedAt.delete(link.id);
    }
  };

  /**
   * Links being read now, so a poll, a panel opening and a new link never fetch one at once and race to store it, each
   * with a promise that resolves once its read ended, however it did.
   */
  const inFlight = new Map<string, Promise<void>>();
  const readEnds = (linkId: string): Promise<void> => inFlight.get(linkId) ?? Promise.resolve();

  /** Reads the links in batches per host and repo, without those being read already, and returns how many reads went out. */
  const pollLinks = async (all: readonly { link: RefPrLink; host: GitHost }[]): Promise<number> => {
    const links = all.filter((l) => !inFlight.has(l.link.id));
    let ended!: () => void;
    const reading = new Promise<void>((resolve) => (ended = resolve));
    for (const { link } of links) inFlight.set(link.id, reading);
    try {
      return await pollBatches(links);
    } finally {
      for (const { link } of links) inFlight.delete(link.id);
      ended();
    }
  };

  const pollBatches = async (links: readonly { link: RefPrLink; host: GitHost }[]): Promise<number> => {
    const groups = new Map<string, { host: GitHost; name: string; repo: string; links: RefPrLink[] }>();
    for (const { link, host } of links) {
      const key = `${link.ref.host}\n${link.ref.repo.toLowerCase()}`;
      const group = groups.get(key) ?? { host, name: link.ref.host, repo: link.ref.repo, links: [] };
      group.links.push(link);
      groups.set(key, group);
    }
    const batches = [...groups.values()].flatMap((g) =>
      chunk(g.links, BATCH_SIZE).map((batch) => ({ ...g, links: batch })),
    );
    /** Hosts that answered with a rate limit or a refused credential this poll: skip their other batches. */
    const stoppedHosts = new Set<string>();
    let reads = 0;
    await mapWithConcurrency(batches, POLL_CONCURRENCY, async (batch) => {
      if (stoppedHosts.has(batch.name)) return;
      reads += 1;
      try {
        await pollBatch(batch.host, batch.name, batch.repo, batch.links);
        loggedErrors.delete(`host:${batch.name}`);
        failedAt.delete(`host:${batch.name}`);
      } catch (error) {
        if (isHostWideError(error)) {
          stoppedHosts.add(batch.name);
          failedAt.set(`host:${batch.name}`, Date.now());
          logOnce(batch.host, `host:${batch.name}`, batch.name, messageOf(error));
          return;
        }
        for (const link of batch.links) {
          failedAt.set(link.id, Date.now());
          logOnce(batch.host, link.id, link.url, messageOf(error));
        }
      }
    });
    return reads;
  };

  /**
   * The polled PR links with the host serving each, or null when polling is off or no host's CLI is signed in. Links
   * that failed lately and links on a host that refused are left out, so no path (the tick, a panel opening, a new
   * link) asks again within the back-off.
   */
  const pollableLinks = async (now: number): Promise<{ link: RefPrLink; host: GitHost }[] | null> => {
    const services = deps.services();
    if (!services.settings.get().githubPolling) return null;
    const statuses = await Promise.all(hosts.all().map((h) => h.ensureStatus()));
    if (!statuses.some((s) => s.authenticated)) return null;
    const links = services.links.listByKind("pr").flatMap((l) => {
      if (l.kind !== "pr" || l.ref === null) return [];
      const host = hosts.forHost(l.ref.host);
      return host && host.status().authenticated && host.reaches(l.ref.host) ? [{ link: l as RefPrLink, host }] : [];
    });
    const ids = new Set(links.map((l) => l.link.id));
    for (const key of failedAt.keys()) {
      if (!backedOff(key, now) || !(key.startsWith("host:") || ids.has(key))) failedAt.delete(key);
    }
    return links.filter((l) => !backedOff(l.link.id, now) && !backedOff(`host:${l.link.ref.host}`, now));
  };

  const isViewed = (taskId: string, now: number): boolean =>
    now - (viewedAt.get(taskId) ?? -Infinity) < PANEL_OPEN_TTL_MS;

  const pollAll = async (now = Date.now()): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      for (const [taskId] of viewedAt) if (!isViewed(taskId, now)) viewedAt.delete(taskId);
      const links = await pollableLinks(now);
      if (!links) return;
      // A host whose allowance runs low keeps to its hot PRs (open panels, recent activity) until the reset.
      const hostsOf = new Map(links.map((l) => [l.link.ref.host, l.host]));
      const low = new Set([...hostsOf].filter(([name, host]) => host.pollBudgetLow(name)).map(([name]) => name));
      for (const [name, host] of hostsOf) {
        if (!low.has(name)) loggedErrors.delete(`low:${name}`);
        else logOnce(host, `low:${name}`, name, "API limit running low: polling only active PRs until it resets");
      }
      const due = links.filter((l) => {
        const viewed = isViewed(l.link.taskId, now);
        if (low.has(l.link.ref.host) && prTier(l.link, now, viewed) !== "hot") return false;
        return prIsDue(l.link, now, viewed);
      });
      await deps.findReleases?.(links, now);
      if (due.length === 0) return;
      const reads = await pollLinks(due);
      // Only when the number of PRs it polls changes: a line every 20 s was most of an idle runner's log, and how many
      // are due changes from poll to poll as PRs fall in and out of their tiers.
      if (links.length !== lastPollCount)
        log.debug?.(`[git] polled ${due.length} of ${links.length} PRs in ${reads} reads`);
      lastPollCount = links.length;
    } catch (error) {
      log.warn(`[git] poll failed: ${messageOf(error)}`);
    } finally {
      polling = false;
    }
  };

  /** Reads one link now and stores it, ending any back-off. Throws on failure. */
  const readOne = async (host: GitHost, link: RefPrLink): Promise<void> => {
    const readAt = deps.services().links.readStamp();
    const read = [{ link, snapshot: await host.readSnapshot(link.ref) }];
    const [{ snapshot }] = (await withReachedDefault(host, link.ref, read)) as [(typeof read)[number]];
    store(link, snapshot, readAt);
    loggedErrors.delete(link.id);
    // A read that worked ends any back-off, so an open panel polls the PR again.
    failedAt.delete(link.id);
    failedAt.delete(`host:${link.ref.host}`);
  };

  return {
    pollAll,
    async pollLink(linkId) {
      try {
        const found = (await pollableLinks(Date.now()))?.find((l) => l.link.id === linkId);
        if (found) await pollLinks([found]);
      } catch (error) {
        log.warn(`[git] couldn't read the new PR link: ${messageOf(error)}`);
      }
    },
    async viewTask(taskId) {
      const now = Date.now();
      viewedAt.set(taskId, now);
      try {
        const links = await pollableLinks(now);
        const stale =
          links?.filter((l) => l.link.taskId === taskId && isOlderThan(l.link, now, PANEL_REFRESH_AGE_MS)) ?? [];
        if (stale.length > 0) await pollLinks(stale);
      } catch (error) {
        log.warn(`[git] panel refresh failed: ${messageOf(error)}`);
      }
    },
    async refresh(link) {
      // Checked before any status read so refreshing a T3 thread or ticket link never spawns a CLI.
      if (link.kind !== "pr" || link.ref === null) return false;
      const host = await hosts.resolve(link.ref.host);
      if (!host) return false;
      await host.requireSignedIn(link.ref.host);
      try {
        await readOne(host, link as RefPrLink);
      } catch (error) {
        throw toAppError(error, "Could not fetch PR: ");
      }
      return true;
    },
    async reread(link, opts) {
      const host = hosts.forHost(link.ref.host);
      if (!host) return;
      try {
        await readOne(host, link);
      } catch (error) {
        if (!opts?.quiet) throw error;
        logOnce(host, link.id, link.url, messageOf(error));
      }
    },
    start() {
      started = true;
      void track("PR poll", () => hosts.checkStatuses().then(() => pollAll()));
      timers.push(setInterval(() => void track("PR poll", () => pollAll()), POLL_TICK_MS).unref());
    },
    stop() {
      started = false;
      for (const timer of timers.splice(0)) clearInterval(timer);
      for (const { timer } of afterMerge.values()) clearTimeout(timer);
      afterMerge.clear();
    },
  };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
