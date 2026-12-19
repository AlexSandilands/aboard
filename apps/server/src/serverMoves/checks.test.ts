import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { holdOnMachine, ownersTask } from "../test/tasks.ts";
import { moveRefusals } from "./checks.ts";

// What stands in the way of a board leaving as the whole server moves (ADR 0043).

describe("what keeps a server from moving", () => {
  it("is work going on, not a task merely placed on a machine", () => {
    const h = createTestHarness({ role: "cortex" });
    const s = h.services;
    const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
    const task = ownersTask(s, {
      projectId: project.id,
      title: "Build it",
      plan: { phases: [{ title: "One", steps: [{ title: "First" }] }] },
    });
    const machineId = holdOnMachine(s, task.id);
    const board = { services: s, db: h.db };
    // The machine keeps nothing of it but a folder, and follows the server to its new address with the hold.
    expect(moveRefusals(board)).toEqual([]);

    const machine = { id: machineId, name: "engine" };
    s.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: crypto.randomUUID(), cwd: "/work", machine } },
      "user",
    );
    const [link] = s.tasks.detail(task.id).links;
    s.links.setSnapshot(link!.id, { status: "busy", inApp: false });
    expect(moveRefusals(board)).toEqual([
      expect.objectContaining({ kind: "running", items: [expect.stringContaining("an agent session on engine")] }),
    ]);
  });
});
