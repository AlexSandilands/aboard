import { afterEach, describe, expect, it, vi } from "vitest";
import { transaction } from "../db/database.ts";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const start = async () => {
  const line = await commandLine();
  const project = line.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = line.services.tasks.create({ projectId: project.id, title: "Ship it", labels: ["bug"] });
  return { ...line, project, task };
};

describe("notifications", () => {
  it("lists them, and marks some, a task's or all of them read", async () => {
    const { own, services, task } = await start();
    const tell = (title: string, taskId: string | null) =>
      services.notifications.notify({ kind: "agent_request", taskId, title, body: "Look", dedupeKey: title })!;
    const first = tell("One", task.id);
    tell("Two", null);
    tell("Three", null);
    expect((await own("notifications list")).text).toContain("3 unread");
    expect((await own("notifications read", { ids: [first.id] })).text).toBe("Marked 1 notification read.");
    expect((await own("notifications read", { task: "1" })).text).toBe("They were read already.");
    expect(((await own("notifications list", { unread: true })).data as { items: unknown[] }).items).toHaveLength(2);
    expect((await own("notifications read", {})).error).toContain("give --all");
    expect((await own("notifications read", { ids: ["zzzz"] })).error).toContain("There is no notification zzzz");
    expect((await own("notifications read", { all: true })).text).toBe("Marked 2 notifications read.");
    expect(services.notifications.list().unread).toBe(0);
  });

  it("finds one that is older than all a page shows, unread or by its id", async () => {
    const { own, agent, server, services, task } = await start();
    const tell = (kind: "agent_request" | "yes_passed_on", title: string, taskId: string | null = null) =>
      services.notifications.notify({ kind, taskId, title, body: "Look", dedupeKey: title })!;
    const oldest = tell("agent_request", "Oldest");
    const yes = tell("yes_passed_on", "Done with your yes", task.id);
    // In one commit: each of its own, they took Windows CI over the 15 s a test has.
    transaction(server.host.contexts()[0]!.db, () => {
      for (let i = 0; i < 510; i += 1) services.notifications.markRead(tell("yes_passed_on", `Done ${i}`).id);
      for (let i = 0; i < 510; i += 1) services.notifications.markRead(tell("agent_request", `Newer ${i}`).id);
    });

    const unread = async (args = {}) =>
      ((await own("notifications list", { unread: true, ...args })).data as { items: Array<{ id: string }> }).items.map(
        (n) => n.id,
      );
    expect(await unread()).toEqual([yes.id, oldest.id]);
    expect(await unread({ kind: "agent_request" })).toEqual([oldest.id]);
    expect(await unread({ limit: 1 })).toEqual([yes.id]);

    // An agent is told of each it leaves, however far down it is.
    expect((await agent("notifications read", { task: "1" })).data).toEqual({ read: 0, left: 1 });
    expect((await own("notifications read", { ids: [oldest.id.slice(0, 13)] })).data).toEqual({ read: 1, left: 0 });
    expect((await agent("notifications read", { all: true })).data).toEqual({ read: 0, left: 1 });
    // Two that start alike.
    vi.spyOn(services.notifications, "list").mockReturnValueOnce({ items: [oldest, yes], unread: 0 });
    expect((await own("notifications read", { ids: ["abcd"] })).error).toContain("2 notifications start with abcd");
  });
});

describe("an agent and what was done with the owner's yes", () => {
  it("leaves those unread, and says so", async () => {
    const { own, agent, services, task } = await start();
    const tell = (kind: "agent_request" | "yes_passed_on", title: string) =>
      services.notifications.notify({ kind, taskId: task.id, title, body: "Look", dedupeKey: title })!;
    const yes = tell("yes_passed_on", "Done with your yes");
    tell("agent_request", "Asks");
    expect((await agent("notifications read", { ids: [yes.id] })).text).toMatch(/^Left 1 notification unread/);
    expect((await agent("notifications read", { task: "1" })).text).toMatch(/^Marked 1 .* read\.\nLeft 1 /);
    expect((await agent("notifications read", { all: true })).data).toEqual({ read: 0, left: 1 });
    expect(services.notifications.list().unread).toBe(1);
    expect((await own("notifications read", { all: true })).data).toEqual({ read: 1, left: 0 });
  });
});

describe("stats, usage and limits", () => {
  it("sums up a period, of the board or of some projects", async () => {
    const { own } = await start();
    const all = await own("stats", { weeks: "4", projects: ["App"] });
    expect(all.text).toMatch(/The last 4 weeks of App, against as long before:\n +Tasks created +1 +was 0/);
    expect(all.data).toMatchObject({ weeks: 4, projects: [{ title: "App" }] });
    expect((await own("stats", { projects: ["Nope"] })).error).toContain("Nope");
  });

  it("shows a period's tokens, or a task's", async () => {
    const { own } = await start();
    expect((await own("usage")).text).toContain("The last 12 weeks:");
    expect((await own("usage", { task: "1" })).text).toBe("Nothing has been counted for #1 Ship it yet.");
    expect((await own("usage", { task: "1", weeks: "4" })).error).toContain("Leave out --weeks");
  });

  it("adds up every kind of token, those from the cache too", async () => {
    const { own, services } = await start();
    const real = await services.stats.weekly(12, []);
    const of = (total: number, previousTotal: number) => ({
      unit: "tokens" as const,
      values: [],
      total,
      previousTotal,
    });
    const kinds = {
      "tokens.input": of(1000, 100),
      "tokens.output": of(200, 20),
      "tokens.cache_read": of(5000, 500),
      "tokens.cache_write": of(300, 30),
      "tokens.unpriced": of(9999, 9999),
    };
    // The names are the service's own, not only this test's.
    expect(Object.keys(real.series)).toEqual(expect.arrayContaining(Object.keys(kinds)));
    vi.spyOn(services.stats, "weekly").mockResolvedValue({ ...real, series: { ...real.series, ...kinds } });
    expect((await own("usage")).text).toMatch(/Tokens: +6500 \(650 in as long before\)/);
  });

  it("shows how much of each plan is used", async () => {
    const { server, own } = await start();
    const now = new Date().toISOString();
    const limits = vi.spyOn(server.host.contexts()[0]!.integrations, "providerLimits").mockResolvedValue({
      refreshAfter: null,
      providers: [
        {
          provider: "claude-code",
          status: "ok",
          message: null,
          checkedAt: now,
          windows: [
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              group: null,
              usedPercent: 41.6,
              resetsAt: new Date(Date.now() + 5 * 3_600_000).toISOString(),
              note: null,
            },
          ],
        },
      ],
    });
    expect((await own("limits", { refresh: true })).text).toBe(
      "Claude Code, checked just now\n  Weekly  42% used  starts over in 5 hours",
    );
    expect(limits).toHaveBeenCalledWith(true);
  });
});

describe("labels", () => {
  it("lists them and gives one a colour, for an agent at once too", async () => {
    const { agent, services } = await start();
    expect((await agent("labels list")).text).toBe("bug  1 task");
    expect((await agent("labels colour", { label: "Bug", hue: 0 })).state).toBe("done");
    expect(services.labels.colors()).toEqual({ bug: 0 });
    await agent("labels colour", { label: "bug", hue: null });
    expect(services.labels.colors()).toEqual({});
  });
});
