import { afterEach, describe, expect, it } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const start = async () => {
  const line = await commandLine();
  const project = line.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  const task = line.services.tasks.create({ projectId: project.id, title: "Ship it", labels: ["bug"] });
  return { ...line, project, task };
};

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
