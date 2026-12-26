import type { PrSnapshot, TaskLink, TaskSummary } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../../test/fixtures.ts";
import type { GitHost } from "./gitHost.ts";
import type { GitHosts } from "./gitHosts.ts";
import { AFTER_MERGE_READS_MS } from "./prPolling.ts";
import { createPrPoller, type RefPrLink } from "./prPoller.ts";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const LONG_AGO = "2026-12-27T08:00:00Z";
const SECOND = 1_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => void vi.useRealTimers());

const snapshot = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  state: "open",
  title: "A PR",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headOid: "a".repeat(40),
  headRef: "feat/x",
  baseRef: "main",
  updatedAt: LONG_AGO,
  headSeenAt: LONG_AGO,
  ...over,
});

/** A poller over PRs of one repository, `github` holding what the host answers for each by number. */
function setup(prs: Record<number, Partial<PrSnapshot>>) {
  const github = new Map(Object.entries(prs).map(([n, over]) => [Number(n), snapshot(over)]));
  const links = [...github].map(([number, shown]): RefPrLink => ({
    id: `l${number}`,
    taskId: `t${number}`,
    kind: "pr",
    url: `https://github.com/o/r/pull/${number}`,
    label: null,
    createdAt: LONG_AGO,
    syncedAt: new Date(NOW).toISOString(),
    ref: { host: "github.com", repo: "o/r", number },
    snapshot: shown,
  }));
  const reads: Array<{ at: number; numbers: readonly number[] }> = [];
  const budget = { low: false };
  const hold: { until: Promise<void> | null } = { until: null };
  /** Holds the reads that start from now on until the function it returns is called; later ones go on as usual. */
  const slow = () => {
    let release!: () => void;
    hold.until = new Promise((resolve) => (release = resolve));
    return { release, over: () => (hold.until = null) };
  };
  const read = (numbers: readonly number[]) => {
    reads.push({ at: (Date.now() - NOW) / SECOND, numbers });
    return numbers.map((n) => github.get(n)!);
  };
  /** What the host says as it is asked, which comes back once the read is let go. */
  const answer = (numbers: readonly number[]) => {
    const said = read(numbers);
    return hold.until ? hold.until.then(() => said) : Promise.resolve(said);
  };
  const host = {
    kind: "github",
    status: () => ({ authenticated: true }),
    ensureStatus: () => Promise.resolve({ authenticated: true }),
    reaches: () => true,
    pollBudgetLow: () => budget.low,
    readSnapshot: (ref: { number: number }) => answer([ref.number]).then(([only]) => only!),
    readSnapshots: (_host: string, _repo: string, numbers: readonly number[]) => answer(numbers),
    mergesOf: () => Promise.resolve([]),
  } as unknown as GitHost;
  const wakeSail = vi.fn<() => void>();
  const poller = createPrPoller({
    services: () => ({
      settings: { get: () => defaultSettings },
      // No task here is in an epic, which is all the poller asks of one.
      tasks: { summary: () => ({ integrationBranch: null }) as TaskSummary },
      links: {
        listByKind: () => links.slice(),
        get: (id) => links.find((l) => l.id === id)!,
        readStamp: () => new Date().toISOString(),
        // As the links service: a read asked before the one stored is dropped.
        setSnapshot: (id, next, opts) => {
          const i = links.findIndex((l) => l.id === id);
          const readAt = opts?.readAt ?? new Date().toISOString();
          if (readAt < links[i]!.syncedAt!) return;
          links[i] = { ...links[i]!, snapshot: next as PrSnapshot, syncedAt: readAt };
        },
      },
    }),
    hosts: {
      all: () => [host],
      forHost: () => host,
      checkStatuses: () => Promise.resolve(),
    } as unknown as GitHosts,
    wakeSail,
    log: { warn() {} },
  });
  const link = (number: number): TaskLink => links.find((l) => l.ref.number === number)!;
  /** GitHub has merged the PR, and the board reads it as after a merge of its own. */
  const merge = async (number: number) => {
    github.set(number, { ...github.get(number)!, state: "merged" });
    await poller.reread(link(number) as RefPrLink);
    reads.length = 0;
  };
  return { poller, github, reads, budget, slow, wakeSail, link, merge };
}

describe("the other PRs into a base one merged into", () => {
  it("are read soon after, and again only while GitHub doesn't know whether they merge cleanly", async () => {
    const t = setup({ 1: {}, 2: {}, 3: {}, 4: { baseRef: "epic/9-other" }, 5: { state: "closed" } });
    t.poller.start();
    // Read a moment ago and quiet for hours, so nothing is due for two minutes.
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    t.github.set(2, snapshot({ mergeable: "unknown" }));
    t.github.set(3, snapshot({ mergeable: "conflicting" }));
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(t.reads).toEqual([{ at: 2, numbers: [2, 3] }]);
    expect(t.wakeSail).toHaveBeenCalledTimes(1);

    t.github.set(2, snapshot());
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(t.reads.slice(1)).toEqual([{ at: 7, numbers: [2] }]);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "mergeable" } });
    // Sail hears of it though the board may show nothing new.
    expect(t.wakeSail).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(t.reads).toHaveLength(2);
    t.poller.stop();
  });

  it("are left to the poll after the last try, however long GitHub takes", async () => {
    const t = setup({ 1: {}, 2: { mergeable: "unknown" } });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    const total = AFTER_MERGE_READS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBeLessThan(2 * 60 * SECOND);
    await vi.advanceTimersByTimeAsync(total);
    expect(t.reads.map((r) => r.at)).toEqual([2, 7, 22, 52, 112]);
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(t.reads).toHaveLength(AFTER_MERGE_READS_MS.length);
    t.poller.stop();
  });

  it("are read once for a run of merges, and not at all while GitHub's allowance is low", async () => {
    const t = setup({ 1: {}, 2: {}, 3: {}, 4: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    await vi.advanceTimersByTimeAsync(1 * SECOND);
    await t.merge(2);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(t.reads).toEqual([{ at: 3, numbers: [3, 4] }]);

    t.budget.low = true;
    await t.merge(3);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(t.reads).toEqual([]);
    t.poller.stop();
  });

  it("are read again when a read from before the merge was still on its way", async () => {
    const t = setup({ 1: {}, 2: {}, 3: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    // Asked before the merge, so it will say what GitHub knew then.
    const early = t.slow();
    const reading = t.poller.pollLink("l2");
    await vi.advanceTimersByTimeAsync(0);
    early.over();
    await t.merge(1);
    t.github.set(2, snapshot({ mergeable: "unknown" }));
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    // The other one doesn't wait for it.
    expect(t.reads).toEqual([{ at: 2, numbers: [3] }]);
    early.release();
    await reading;
    await vi.advanceTimersByTimeAsync(0);
    expect(t.reads.slice(1)).toEqual([{ at: 4, numbers: [2] }]);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "unknown" } });
    // And followed until GitHub knows.
    t.github.set(2, snapshot({ mergeable: "conflicting" }));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(t.reads.slice(2)).toEqual([{ at: 9, numbers: [2] }]);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "conflicting" } });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(t.reads).toHaveLength(3);
    t.poller.stop();
  });

  it("are read once more after a second merge that came during a slow read for the first", async () => {
    const t = setup({ 1: {}, 2: {}, 3: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    const first = t.slow();
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(t.reads).toEqual([{ at: 2, numbers: [2, 3] }]);
    first.over();
    await t.merge(2);
    t.github.set(3, snapshot({ mergeable: "conflicting" }));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(t.reads).toEqual([]);
    first.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.reads).toEqual([{ at: 5, numbers: [3] }]);
    expect(t.link(3)).toMatchObject({ snapshot: { mergeable: "conflicting" } });
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(t.reads).toHaveLength(1);
    t.poller.stop();
  });

  it("keep what a scheduled read said when a direct one asked before it comes back later", async () => {
    const t = setup({ 1: {}, 2: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    // As Into main does right after its merge, while GitHub hasn't worked it out.
    t.github.set(2, snapshot({ mergeable: "unknown" }));
    const direct = t.slow();
    const rereading = t.poller.reread(t.link(2) as RefPrLink);
    direct.over();
    t.github.set(2, snapshot({ mergeable: "conflicting" }));
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(t.reads.map((r) => r.at)).toEqual([0, 2]);
    direct.release();
    await rereading;
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "conflicting" } });
    await vi.advanceTimersByTimeAsync(60 * SECOND);
    expect(t.reads).toHaveLength(2);
    t.poller.stop();
  });

  it("are followed on when a direct read asked during a scheduled one says GitHub doesn't know yet", async () => {
    const t = setup({ 1: {}, 2: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    const scheduled = t.slow();
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    scheduled.over();
    t.github.set(2, snapshot({ mergeable: "unknown" }));
    // Its own read at once, not the end of the one going on.
    await t.poller.reread(t.link(2) as RefPrLink);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "unknown" } });
    scheduled.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "unknown" } });
    t.github.set(2, snapshot());
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(t.reads.map((r) => r.at)).toEqual([2, 3, 8]);
    expect(t.link(2)).toMatchObject({ snapshot: { mergeable: "mergeable" } });
    t.poller.stop();
  });

  it("include the ones stacked on each of a run of merges", async () => {
    const t = setup({
      1: { headRef: "feat/a" },
      2: { headRef: "feat/b" },
      3: { baseRef: "feat/a" },
      4: { baseRef: "feat/b" },
      5: { baseRef: "feat/c" },
    });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.merge(1);
    await t.merge(2);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(t.reads).toEqual([{ at: 2, numbers: [3, 4] }]);
    t.poller.stop();
  });

  it("aren't read for a PR that was merged when it was linked, or once the poller stopped", async () => {
    const t = setup({ 1: { state: "merged" }, 2: {}, 3: {} });
    t.poller.start();
    await vi.advanceTimersByTimeAsync(0);
    await t.poller.reread(t.link(1) as RefPrLink);
    await t.merge(2);
    t.poller.stop();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(t.reads).toEqual([]);
  });
});

describe("a repository with no CI", () => {
  it("wakes Sail with the read that ends the wait for checks, which changes nothing on the board", async () => {
    const seen = new Date(NOW - 50 * SECOND).toISOString();
    const t = setup({ 1: { checks: "none", noCi: true, headSeenAt: seen, updatedAt: seen } });
    await t.poller.pollAll();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await t.poller.reread(t.link(1) as RefPrLink);
    expect(t.wakeSail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await t.poller.reread(t.link(1) as RefPrLink);
    expect(t.wakeSail).toHaveBeenCalledTimes(1);
    // And not with every read after it.
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await t.poller.reread(t.link(1) as RefPrLink);
    expect(t.wakeSail).toHaveBeenCalledTimes(1);
  });
});
