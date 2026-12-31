import type { ActivityReport, Machine, MachineCapability, MachineCheckout, Project } from "@repo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { Services } from "../../services/types.ts";
import { createActivityReports } from "./activityReports.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";

// When Cortex reads each machine's activity (docs/features/stats.md#commits): hourly, when the machine comes up, and
// when Stats opens on an old read, one read at a time per machine. The machine and the store are faked: what matters
// here is what is sent when.

const HOUR = 60 * 60_000;

function setup() {
  const clock = { now: Date.parse("2026-12-17T12:00:00Z") };
  const projects = [
    { id: "p1", title: "App", onMachine: null },
    { id: "p2", title: "Site", onMachine: null },
    { id: "p3", title: "Notes", onMachine: { machineId: "m2", folder: "/notes" } },
  ] as unknown as Project[];
  const machines = [
    { id: "m1", name: "engine", connection: "connected" },
    { id: "m2", name: "laptop", connection: "connected" },
  ] as Machine[];
  const checkouts: Record<string, MachineCheckout[]> = {
    m1: [
      { projectId: "p1", title: "App", path: "~/app", state: "ready" },
      { projectId: "p2", title: "Site", path: "~/site", state: "missing" },
    ],
    m2: [{ projectId: "p2", title: "Site", path: "~/site", state: "ready" }],
  };
  const cannot = new Set<string>();
  const stored = new Map<string, string>();
  const failStore = { on: false };
  const services = {
    projects: {
      list: () => projects,
      get: (id: string) => projects.find((p) => p.id === id)!,
    },
    fleet: { get: (id: string) => machines.find((m) => m.id === id)! },
    activity: {
      readArgs: (m: string, p: string) => ({ since: stored.get(`${m}/${p}`) ?? null }),
      lastStored: (m: string, p: string) => stored.get(`${m}/${p}`) ?? null,
      store: (m: string, p: string, report: ActivityReport) => {
        if (failStore.on) throw new Error("disk full");
        stored.set(`${m}/${p}`, report.readTo);
        return true;
      },
    },
  } as unknown as Services;
  const fleet = {
    list: () => ({ machines }),
    machine: (id: string) => machines.find((m) => m.id === id) ?? null,
    can: (id: string, capability: MachineCapability) => !cannot.has(`${id}/${capability}`),
    checkouts: (id: string) => checkouts[id] ?? null,
  } as unknown as Pick<FleetIntegration, "list" | "machine" | "can" | "checkouts">;
  const sent: Array<{ machine: string; project: string; since: string | null }> = [];
  let inFlight = 0;
  let mostAtOnce = 0;
  /** Machines that answer only when their entry is called. */
  const held = new Map<string, () => void>();
  const work = {
    taskless: async (
      machine: string,
      target: { projectId: string },
      _spec: unknown,
      args: { since: string | null },
    ) => {
      sent.push({ machine, project: target.projectId, since: args.since });
      inFlight += 1;
      mostAtOnce = Math.max(mostAtOnce, inFlight);
      await new Promise<void>((resolve) => {
        if (held.has(machine)) held.set(machine, resolve);
        else setTimeout(resolve, 1);
      });
      inFlight -= 1;
      return { commits: [], usage: [], readTo: new Date(clock.now).toISOString() };
    },
  } as unknown as Pick<RemoteWork, "taskless">;
  const events: string[] = [];
  const reports = createActivityReports({
    bus: { publish: (event) => void events.push(event.type) },
    services: () => services,
    fleet,
    work,
    now: () => clock.now,
    log: { warn: () => {} },
  });
  const sentTo = () => sent.map((s) => `${s.machine}/${s.project}`).sort();
  return { clock, events, held, machines, cannot, stored, failStore, sent, sentTo, reports, mostAt: () => mostAtOnce };
}

describe("activity reports", () => {
  it("reads every project a connected machine has a folder of when it comes up, once, one read at a time", async () => {
    const { reports, sentTo, mostAt, sent } = setup();
    reports.connected("m1");
    reports.connected("m2");
    reports.connected("m1");
    await reports.idle();
    // p2 isn't ready on m1; p3 is keyed by m2's folder.
    expect(sentTo()).toEqual(["m1/p1", "m2/p2", "m2/p3"]);
    expect(mostAt()).toBeLessThanOrEqual(2);
    sent.length = 0;
    reports.connected("m2");
    await reports.idle();
    expect(sent).toEqual([]);
  });

  it("reads hourly, from where the last read stopped, and passes over a machine too old for it", async () => {
    const { reports, sent, sentTo, clock, cannot } = setup();
    cannot.add("m2/activityReports");
    reports.start();
    reports.stop();
    await reports.idle();
    expect(sentTo()).toEqual(["m1/p1"]);
    expect(sent[0]?.since).toBeNull();
    const first = new Date(clock.now).toISOString();

    sent.length = 0;
    clock.now += HOUR - 1;
    reports.start();
    reports.stop();
    await reports.idle();
    expect(sent).toEqual([]);

    clock.now += 1;
    reports.start();
    reports.stop();
    await reports.idle();
    expect(sent).toEqual([{ machine: "m1", project: "p1", since: first }]);
  });

  it("keeps where it was when a read can't be stored, and asks again later", async () => {
    const { reports, sent, clock, failStore, stored } = setup();
    failStore.on = true;
    reports.connected("m1");
    await reports.idle();
    expect(stored.size).toBe(0);
    failStore.on = false;
    sent.length = 0;
    clock.now += 5 * 60_000;
    reports.start();
    reports.stop();
    await reports.idle();
    // A failed read waits before it is asked again.
    expect(sent.filter((s) => s.machine === "m1")).toEqual([]);
    clock.now += 6 * 60_000;
    reports.start();
    reports.stop();
    await reports.idle();
    expect(sent.filter((s) => s.machine === "m1")).toEqual([{ machine: "m1", project: "p1", since: null }]);
  });

  it("reads for Stats only what is older than 15 minutes, in the projects asked for", async () => {
    const { reports, sentTo, sent, clock } = setup();
    expect(reports.freshen(["p2"])).toBe(true);
    await reports.idle();
    expect(sentTo()).toEqual(["m2/p2"]);
    sent.length = 0;
    clock.now += 14 * 60_000;
    expect(reports.freshen(null)).toBe(true);
    await reports.idle();
    expect(sentTo()).toEqual(["m1/p1", "m2/p3"]);
    expect(reports.freshen(null)).toBe(false);
    sent.length = 0;
    clock.now += 2 * 60_000;
    reports.freshen(null);
    await reports.idle();
    expect(sentTo()).toEqual(["m2/p2"]);
  });

  it("asks the machines after Stats is answered, and tells it once when they all have", async () => {
    const { reports, sent, events, held } = setup();
    held.set("m1", () => {});
    expect(reports.freshen(null)).toBe(true);
    // Working out what to send takes time on a large project: not before the answer.
    expect(sent).toEqual([]);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual([]);
    held.get("m1")!();
    await reports.idle();
    expect(events).toEqual(["stats.changed"]);
  });

  it("asks once for two pages open at once, and joins a read already under way", async () => {
    const { reports, sentTo, events, held } = setup();
    held.set("m1", () => {});
    held.set("m2", () => {});
    reports.connected("m1");
    expect(reports.freshen(null)).toBe(true);
    expect(reports.freshen(["p1"])).toBe(true);
    await vi.waitFor(() => expect(sentTo()).toEqual(["m1/p1", "m2/p2"]));
    expect(reports.freshen(["p2"])).toBe(true);
    held.get("m1")!();
    held.get("m2")!();
    await vi.waitFor(() => expect(sentTo()).toEqual(["m1/p1", "m2/p2", "m2/p3"]));
    held.get("m2")!();
    await reports.idle();
    expect(sentTo()).toEqual(["m1/p1", "m2/p2", "m2/p3"]);
    expect(events).toEqual(["stats.changed"]);
  });

  it("tells Stats of the others' answers while one machine doesn't answer, once", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { reports, sent, events, held } = setup();
      held.set("m1", () => {});
      reports.freshen(null);
      await vi.waitFor(() => expect(sent).toHaveLength(3));
      await new Promise((resolve) => setTimeout(resolve, 10));
      vi.advanceTimersByTime(10_000);
      expect(events).toEqual(["stats.changed"]);
      // Nothing new since.
      vi.advanceTimersByTime(60_000);
      expect(events).toHaveLength(1);
      expect(reports.freshen(null)).toBe(true);
      reports.stop();
      held.get("m1")!();
      await reports.idle();
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't queue a read the schedule finds due while it is still going", async () => {
    const { reports, events, held, sentTo } = setup();
    held.set("m1", () => {});
    expect(reports.freshen(["p1"])).toBe(true);
    await vi.waitFor(() => expect(sentTo()).toEqual(["m1/p1"]));
    reports.start();
    reports.stop();
    held.get("m1")!();
    await reports.idle();
    expect(sentTo().filter((s) => s === "m1/p1")).toHaveLength(1);
    expect(events).toEqual(["stats.changed"]);
  });

  it("tells Stats when a read failed too, and doesn't ask again at once", async () => {
    const { reports, events, failStore } = setup();
    failStore.on = true;
    expect(reports.freshen(null)).toBe(true);
    await reports.idle();
    expect(events).toEqual(["stats.changed"]);
    expect(reports.freshen(null)).toBe(false);
  });

  it("asks nobody and tells nobody with no machine connected, or for a read Stats didn't ask for", async () => {
    const { reports, machines, sent, events } = setup();
    reports.connected("m1");
    await reports.idle();
    expect(events).toEqual([]);
    sent.length = 0;
    for (const m of machines) m.connection = "disconnected" as Machine["connection"];
    expect(reports.freshen(null)).toBe(false);
    await reports.idle();
    expect(sent).toEqual([]);
    expect(events).toEqual([]);
  });
});
