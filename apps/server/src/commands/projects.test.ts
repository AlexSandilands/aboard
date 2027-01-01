import type { UpdateProjectInput } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const start = async () => {
  const line = await commandLine();
  const { services } = line;
  const add = (name: string) => services.projects.create({ title: name, repository: `github.com/acme/${name}` });
  return { ...line, app: add("App"), site: add("Site") };
};

describe("projects set", () => {
  it("asks for another branch as the board does, and keeps no login of an address", async () => {
    const { server, own, app } = await start();
    const { integrations } = server.host.contexts()[0]!;
    const update = vi.spyOn(integrations, "updateProject");
    const { state } = await own("projects set", {
      projectId: "App",
      newRepository: "https://me:t0ken@github.com/acme/shop.git",
    });
    expect(state).toBe("done");
    expect(JSON.stringify(update.mock.calls satisfies Array<[string, UpdateProjectInput]>)).not.toContain("t0ken");
    expect(JSON.stringify((await own("history")).data)).not.toContain("t0ken");
    vi.spyOn(integrations, "checkTargetBranch").mockRejectedValueOnce(new AppError("VALIDATION", "no such branch"));
    expect((await own("projects set", { projectId: app.id, targetBranch: "develop" })).error).toContain(
      "no such branch",
    );
  });

  it("has an agent's wait, and refuses it when the project was changed since", async () => {
    const { services, own, agent, answer, app } = await start();
    const asked = await agent("projects set", { projectId: "App", name: "Shop" });
    expect(asked.run?.question).toMatchObject({
      title: "Change the project App?",
      facts: [{ label: "Name", value: "App → Shop" }],
    });
    await own("projects set", { projectId: "App", name: "Till" });
    expect((await answer(asked)).error).toContain("was changed since this was asked");
    expect(services.projects.get(app.id).title).toBe("Till");
    expect((await answer(await agent("projects set", { projectId: "Till", archive: true }))).state).toBe("done");
    expect(services.projects.list().map((p) => p.title)).toEqual(["Site", "General"]);
  });
});

describe("the other project commands", () => {
  it("orders them, and deletes one with its tasks only on a yes", async () => {
    const { services, own, answer, app } = await start();
    services.tasks.create({ projectId: app.id, title: "Ship it" });
    expect((await own("projects order", { projects: ["Site"] })).text).toMatch(/Site, .*App|Site, App/);
    const asked = await own("projects delete", { projectId: "App" });
    expect(asked.run?.question?.facts).toEqual([{ label: "Tasks", value: "1, 1 of them open" }]);
    // The yes is for these tasks and this name, and says so of those in the trash too.
    services.tasks.delete([services.tasks.create({ projectId: app.id, title: "Old" }).id], {}, "user");
    expect((await answer(asked)).error).toContain("App or its tasks changed since this was asked");
    const named = await own("projects delete", { projectId: "App" });
    expect(named.run?.question?.facts[0]!.value).toBe("1, 1 of them open, and 1 in the trash");
    services.projects.update(app.id, { title: "Till" });
    expect((await answer(named)).error).toContain("Till or its tasks changed");
    services.projects.update(app.id, { title: "App" });
    expect(services.tasks.summaries({ projectId: app.id })).toHaveLength(1);
    expect((await answer(await own("projects delete", { projectId: "App" }))).text).toBe("Deleted App and its tasks.");
    expect(services.projects.list().map((p) => p.title)).toEqual(["Site", "General"]);
  });

  it("refuses a check that would run something", async () => {
    const { own } = await start();
    const checks = [{ label: "Tests", program: "make", args: ["test"] }];
    expect((await own("projects checks set", { projectId: "App", checks })).error).toContain("can only ask a tool");
  });
});
