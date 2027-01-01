import type { BoardEvent } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { createTestHarness } from "../test/harness.ts";

function setup(now: () => Date = () => new Date("2026-10-01T12:00:00")) {
  const h = createTestHarness({ integrations: { now } });
  const s = h.services;
  // Sail updates are off by default; most of these tests use them as a plain kind.
  s.settings.update({ notifications: { switches: { news: true } } });
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const task = s.tasks.create({
    projectId: project.id,
    title: "Ship it",
    plan: { phases: [{ title: "Build", steps: [{ title: "a" }] }] },
    links: [
      { value: "https://github.com/acme/app/pull/7" },
      { t3Thread: { environmentId: "env", threadId: "thread-1" } },
    ],
  });
  const prLink = s.links.listByKind("pr").find((l) => l.taskId === task.id)!;
  const threadLink = s.links.listByKind("t3_thread").find((l) => l.taskId === task.id)!;
  const created = () =>
    h.events.filter(
      (e): e is Extract<BoardEvent, { type: "notification.created" }> => e.type === "notification.created",
    );
  const inbox = () => s.notifications.list().items;
  // On Cortex a task is reviewed on the machine that holds it (ADR 0042).
  const held = () => {
    const machine = s.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d" }],
    });
    createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
  };
  return { ...h, s, project, task, prLink, threadLink, created, inbox, held };
}

describe("switches", () => {
  it("can't silence what the backup did", () => {
    const { s, inbox } = setup();
    s.settings.update({
      notifications: {
        switches: { needs_you: false, pull_requests: false, sail_trouble: false, quiet: false, news: false },
      },
    });
    s.notifications.notify({ kind: "backup_notice", title: "Set aside", body: "", dedupeKey: "b" });
    s.notifications.notify({ kind: "agent_request", title: "Look", body: "", dedupeKey: "r" });
    expect(inbox().map((n) => n.kind)).toEqual(["backup_notice"]);
  });
});
