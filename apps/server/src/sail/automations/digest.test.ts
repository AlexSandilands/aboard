import { SAIL_DIGEST } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createDigestGenerator } from "../digest.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import type { Runner, RunnerRequest } from "../types.ts";
import { digest } from "./digest.ts";

// 2026-10-12 is a Monday.
const at = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute);
const plan = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

type Behaviour = (request: RunnerRequest) => Promise<{ result: string | null; costUsd?: number }>;
const NO_AGENT: Behaviour = () => Promise.reject(new Error("no agent in this test"));

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup(behaviour: Behaviour = NO_AGENT) {
  // Only Date is ours: the engine's passes are called by hand. Friday 9 October, after that day's slot.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(9, 12));
  const requests: RunnerRequest[] = [];
  const runner: Runner = {
    start: async (request, update) => {
      requests.push(request);
      const out = await behaviour(request);
      if (out.costUsd !== undefined) update?.({ costUsd: out.costUsd });
      return { runner: "headless", ...out };
    },
  };
  const h = createTestHarness({ integrations: { automations: [digest], sailRunner: runner } });
  // Sail updates are off by default; these tests are about them.
  h.services.settings.update({ notifications: { kinds: { sail_notice: true } } });
  const s = h.services;
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner,
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const configure = (config: Record<string, unknown> = {}) =>
    s.sail.setScope("board", null, SAIL_DIGEST, { mode: "on", config });
  const pass = async (when: Date) => {
    vi.setSystemTime(when);
    await engine.pass();
    await engine.idle();
  };
  /** A task moves at `when` (the 10th at noon unless said), then the clock goes back to where it was. */
  const work = (when = at(10, 12)) => {
    const before = new Date();
    vi.setSystemTime(when);
    const task = s.tasks.create({ projectId: project.id, title: "Add exports", plan });
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    vi.setSystemTime(before);
    return task;
  };
  const digests = () => s.digests.list().items;
  const generator = () => createDigestGenerator({ services: () => h.services, runner });
  return { ...h, s, project, configure, pass, work, requests, digests, generator };
}

describe("the digest automation", () => {
  it("makes a plain digest at the set time, once a day, covering since the last one", async () => {
    const { s, configure, work, pass, digests } = setup();
    configure({ time: "09:00" });
    // Switched on after the 9th's slot: nothing is owed for it.
    await pass(at(10, 8, 59));
    expect(digests()).toEqual([]);

    const task = work(at(10, 8, 59));
    await pass(at(10, 9, 0));
    const [first] = digests();
    expect(first).toMatchObject({ mode: "plain", trigger: "schedule", note: null, readAt: null });
    expect(first!.bodyMd).toContain(`#${task.number} Add exports: Planned → In Progress`);
    expect(first!.to).toBe(at(10, 9, 0).toISOString());

    await pass(at(10, 9, 30));
    expect(digests()).toHaveLength(1);

    await pass(at(11, 9, 0));
    const [second] = digests();
    expect(digests()).toHaveLength(2);
    expect(second!.from).toBe(first!.to);
    expect(second!.bodyMd).toContain("Nothing changed");

    expect(s.notifications.list().items.filter((n) => n.kind === "sail_notice")).toHaveLength(2);
  });

  it("skips weekends when asked, and makes one digest for the days missed", async () => {
    const { configure, pass, digests } = setup();
    // Switched on on Friday 2026-10-16 after its slot; the 17th is a Saturday.
    vi.setSystemTime(at(16, 12));
    configure({ weekdaysOnly: true });
    await pass(at(17, 10, 0));
    expect(digests()).toEqual([]);
    await pass(at(18, 10, 0));
    expect(digests()).toEqual([]);
    await pass(at(19, 9, 0));
    expect(digests()).toHaveLength(1);
  });

  it("counts a digest made by hand as that day's", async () => {
    const { configure, pass, digests, generator } = setup();
    configure();
    vi.setSystemTime(at(10, 9, 30));
    await generator().generate();
    expect(digests()).toMatchObject([{ trigger: "manual" }]);
    await pass(at(10, 10, 0));
    expect(digests()).toHaveLength(1);
    await pass(at(11, 9, 0));
    expect(digests()).toHaveLength(2);
  });

  it("leaves projects switched Off out of the digest", async () => {
    const { s, configure, pass, digests, work } = setup();
    const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
    const hidden = s.tasks.create({ projectId: other.id, title: "Hidden work", plan });
    configure();
    s.sail.setScope("project", other.id, SAIL_DIGEST, { mode: "off" });
    vi.setSystemTime(at(10, 12));
    s.tasks.move(hidden.id, { status: "in_progress" }, "agent");
    work();
    await pass(at(11, 9, 0));
    const [made] = digests();
    expect(made!.bodyMd).toContain("## Alpha");
    expect(made!.bodyMd).not.toContain("Beta");
    expect(made!.bodyMd).not.toContain("Hidden work");
  });

  it("makes nothing in dry-run beyond a skipped run", async () => {
    const { s, configure, pass, digests } = setup();
    s.sail.updateEngine({ dryRun: true });
    configure();
    await pass(at(11, 9, 0));
    expect(digests()).toEqual([]);
    expect(s.sail.hasRun(SAIL_DIGEST, "digest:2026-10-11T09:00:00", true)).toBe(true);
  });
});

describe("a summarised digest", () => {
  const written = "Alpha moved forward.";

  // A Cortex runs no agent of its own, and a digest is never sent to a machine: it comes out plain.
  it("comes out plain on a Cortex, saying an agent needs a runner, and starts nothing", async () => {
    const { s, configure, work, pass, digests, requests } = setup(() => Promise.resolve({ result: written }));
    configure({ mode: "summarised" });
    work();
    await pass(at(11, 9, 0));
    expect(requests).toEqual([]);
    expect(digests()).toMatchObject([{ mode: "plain", note: "Plain, because running an agent needs a runner" }]);
    expect(digests()[0]!.bodyMd).toContain("Add exports: Planned → In Progress");
    expect(s.sail.status().active).toEqual([]);
  });

  it("doesn't start an agent for a quiet period", async () => {
    const { configure, pass, digests, requests } = setup(() => Promise.resolve({ result: written }));
    configure({ mode: "summarised" });
    await pass(at(11, 9, 0));
    expect(requests).toEqual([]);
    expect(digests()).toMatchObject([{ mode: "plain", note: null }]);
  });
});

describe("digest now", () => {
  it("makes a plain digest straight away, as a run of its own", async () => {
    const { s, work, generator, digests } = setup();
    work();
    vi.setSystemTime(at(10, 13, 0));
    const started = await generator().generate();
    expect(started.digest).toMatchObject({ mode: "plain", trigger: "manual" });
    expect(digests()).toHaveLength(1);
    expect(s.sail.status().active).toEqual([]);
  });
});
