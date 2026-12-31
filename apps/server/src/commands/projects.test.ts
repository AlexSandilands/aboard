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
  it("changes it at once for the owner, and shows both sides", async () => {
    const { services, own, app } = await start();
    const did = await own("projects set", { projectId: "app", name: "Shop", icon: "🛒", reviewModel: "tier:deep" });
    expect(did).toMatchObject({ state: "done", error: null });
    expect(did.text).toBe(
      "Changed Shop:\n  Name: App → Shop\n  Reviewer's model: the board's → tier:deep\n  Icon: none → 🛒",
    );
    expect(services.projects.get(app.id)).toMatchObject({ title: "Shop", reviewModel: { tier: "deep" } });
    expect((await own("projects set", { projectId: "Shop", reviewModel: null })).text).toContain("→ the board's");
  });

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

  it("refuses at once a repository that is taken, no address, or a branch that isn't there", async () => {
    const { server, agent, own } = await start();
    const { integrations } = server.host.contexts()[0]!;
    const change = (args: Record<string, unknown>) => agent("projects set", { projectId: "App", ...args });
    expect((await change({ newRepository: "github.com/acme/Site" })).error).toContain(
      "already uses this repository: Site",
    );
    expect((await change({ newRepository: "nowhere" })).state).toBe("error");
    vi.spyOn(integrations, "checkTargetBranch").mockRejectedValue(
      new AppError("VALIDATION", "There is no branch develop"),
    );
    expect((await change({ targetBranch: "develop" })).error).toContain("There is no branch develop");
    expect((await own("requests list")).text).toBe("Nothing waits for a yes.");
    // Without one it has none: the board has no repository to follow.
    server.host.contexts()[0]!.services.projects.create({ title: "Loose" });
    const given = await own("projects set", { projectId: "Loose", newRepository: "github.com/acme/loose" });
    expect(given.text).toContain("Repository: none → github.com/acme/loose");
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

  it("tells what was saved, where that isn't all that was asked", async () => {
    const { server, services, own, onMachine, machineId, app } = await start();
    const { integrations } = server.host.contexts()[0]!;
    const update = integrations.updateProject.bind(integrations);
    // As the board does when the new repository hasn't the branch (integrations/index.ts).
    vi.spyOn(integrations, "updateProject").mockImplementation(async (id, input) => {
      const { targetBranch: _missing, ...rest } = input;
      return { ...(await update(id, rest)), note: "github.com/acme/shop has no branch develop." };
    });
    services.devices.setPassesOnYes(machineId, true);
    const did = await onMachine(
      "projects set",
      { projectId: "App", newRepository: "github.com/acme/shop", targetBranch: "develop" },
      { saidYes: true },
    );
    expect(did.error).toBeNull();
    expect(services.projects.get(app.id)).toMatchObject({ repository: "github.com/acme/shop" });
    const [told] = services.notifications.list({ kind: "yes_passed_on" }).items;
    const kept = await own("history", { id: did.run!.id });
    for (const text of [did.text, told!.body, kept.text]) {
      expect(text).toMatch(/Repository: +github\.com\/acme\/App → github\.com\/acme\/shop/i);
      expect(text).toContain("has no branch develop");
      expect(text).not.toContain("Target branch");
    }
  });

  it("calls no change what leaves a project on the only machine there is", async () => {
    const { services, own, machineId, app } = await start();
    const engine = services.fleet.add({
      instanceId: "11111111-1111-4111-8111-111111111111",
      name: "engine",
      routes: [{ kind: "socket", deviceId: machineId }],
    });
    services.projects.update(app.id, { runOn: engine.id });
    const cleared = await own("projects set", { projectId: "App", machine: null });
    expect(cleared.error).toBe("App is set that way already");
    const named = await own("projects set", { projectId: "App", machine: null, name: "Shop" });
    expect((named.data as { changes: unknown[] }).changes).toEqual([{ label: "Name", before: "App", after: "Shop" }]);
  });

  it("refuses what names nothing to change, or no model, skill or machine", async () => {
    const { own } = await start();
    const refusal = async (args: Record<string, unknown>) =>
      (await own("projects set", { projectId: "App", ...args })).error;
    expect(await refusal({})).toBe("Say what to change");
    expect(await refusal({ name: "App" })).toContain("already");
    expect(await refusal({ reviewModel: "clever" })).toContain('"clever" is no model');
    expect(await refusal({ reviewSkill: "clever" })).toContain("There is no skill clever");
    expect(await refusal({ machine: "mars" })).toContain('No connected machine is called "mars"');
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

  it("lists its branches", async () => {
    const { server, own } = await start();
    vi.spyOn(server.host.contexts()[0]!.integrations, "targetBranches").mockResolvedValue({
      defaultBranch: "main",
      branches: ["main", "develop"],
      more: false,
    });
    expect((await own("projects branches", { projectId: "App" })).text).toBe(
      "App's tasks go into main.\n  main (default)\n  develop",
    );
  });

  it("takes checks from a list, accepts and removes them, and has an agent's wait with both lists", async () => {
    const { services, own, agent, answer, app } = await start();
    const pnpm = { label: "pnpm 11", program: "pnpm", args: ["--version"], expect: { minVersion: "11" } };
    const set = await own("projects checks set", {
      projectId: "App",
      checks: [pnpm, { ...pnpm, label: "Draft", program: "node", accepted: false }],
    });
    expect(set.error).toBeNull();
    const [first, draft] = services.projects.get(app.id).checklist!.checks;
    expect(first).toMatchObject({ accepted: true, expect: { exitCode: 0, minVersion: "11" } });

    const asked = await agent("projects checks set", { projectId: "App", accept: [draft!.id], remove: [first!.id] });
    expect(asked.run?.question?.texts?.[0]).toEqual({
      label: "Checks",
      before:
        "Checks are on\npnpm 11: pnpm --version, 11 or later\nDraft: node --version, 11 or later [proposed, doesn't run]",
      after: "Checks are on\nDraft: node --version, 11 or later",
    });
    await answer(asked);
    expect(services.projects.get(app.id).checklist!.checks).toMatchObject([{ label: "Draft", accepted: true }]);
    expect((await own("projects checks show", { projectId: "App" })).text).toContain("node --version");
    expect((await agent("projects checks run", { projectId: "App" })).state).toBe("done");
    expect((await own("projects checks set", { projectId: "App", switch: "off" })).text).toContain("are off");
    expect((await own("projects checks set", { projectId: "App", accept: ["nope"] })).error).toContain("no check nope");
  });

  it("says on which machines the checks run now, and why not on the others", async () => {
    const { server, own } = await start();
    const { projectChecks } = server.host.contexts()[0]!.integrations;
    const text = async () => (await own("projects checks run", { projectId: "App" })).text;
    expect(await text()).toBe("No check was started.\nApp has no checks.");
    const machine = (name: string, why: string | null) => ({ machineId: name, name, why });
    const runNow = vi.spyOn(projectChecks, "runNow");
    runNow.mockReturnValue([machine("engine", null), machine("shuttle", "it isn't connected")]);
    expect(await text()).toMatch(/^Checking on engine\. .*\nNot on shuttle: it isn't connected\.$/);
    runNow.mockReturnValue([machine("shuttle", "it isn't connected")]);
    expect(await text()).toBe("No check was started.\nNot on shuttle: it isn't connected.");
  });

  it("starts no checks on a machine that waits for an update, and says so", async () => {
    const { server, services, own, machineId, app } = await start();
    const { fleet } = server.host.contexts()[0]!.integrations;
    const engine = services.fleet.add({
      instanceId: "11111111-1111-4111-8111-111111111111",
      name: "engine",
      routes: [{ kind: "socket", deviceId: machineId }],
    });
    const checks = [{ label: "pnpm 11", program: "pnpm", args: ["--version"], expect: { minVersion: "11" } }];
    await own("projects checks set", { projectId: "App", checks });
    const listed = fleet.list();
    vi.spyOn(fleet, "list").mockReturnValue({
      ...listed,
      machines: listed.machines.map((m) => ({ ...m, connection: "connected" as const })),
    });
    vi.spyOn(fleet, "clonesProjects").mockReturnValue(false);
    vi.spyOn(fleet, "can").mockReturnValue(true);
    vi.spyOn(fleet, "checkouts").mockReturnValue([{ projectId: app.id, title: "App", path: "~/app", state: "ready" }]);
    const held = vi.spyOn(services.fleet, "heldForUpdate").mockReturnValue(true);
    const run = await own("projects checks run", { projectId: "App" });
    expect(held).toHaveBeenCalledWith(engine.id);
    expect(run.text).toMatch(/^No check was started\.\nNot on engine: engine starts nothing new until its server/);
    // Changing them says it too, and not that they are being checked now.
    const set = await own("projects checks set", { projectId: "App", checks: [{ ...checks[0], label: "pnpm" }] });
    expect(set.text).toContain("engine starts nothing new");
    expect(set.text).not.toContain("checking now");
  });

  it("tells the owner what the checks were when an agent changes them on a yes it passes on", async () => {
    const { services, own, onMachine, machineId } = await start();
    const checks = [{ label: "pnpm 11", program: "pnpm", args: ["--version"], expect: { minVersion: "11" } }];
    await own("projects checks set", { projectId: "App", checks });
    services.devices.setPassesOnYes(machineId, true);
    const did = await onMachine("projects checks set", { projectId: "App", checks: [] }, { saidYes: true });
    expect(did).toMatchObject({ state: "done", error: null });
    const [told] = services.notifications.list({ kind: "yes_passed_on" }).items;
    expect(told!.body).toMatch(/Checks: Checks are on pnpm 11: pnpm --version, 11 or later → Checks are on/);
    const kept = await own("history", { id: did.run!.id });
    expect(kept.text).toContain("Checks, before:\nChecks are on\npnpm 11: pnpm --version, 11 or later");
    // The list leaves it out, however long it is.
    expect((await own("history")).text).not.toContain("or later");
  });

  it("tells the owner what the order was when an agent changes it on a yes it passes on", async () => {
    const { services, onMachine, machineId } = await start();
    const before = services.projects.list().map((p) => p.title);
    const last = before.at(-1)!;
    services.devices.setPassesOnYes(machineId, true);
    const did = await onMachine("projects order", { projects: [last] }, { saidYes: true });
    expect(did).toMatchObject({ state: "done", error: null });
    const after = [last, ...before.slice(0, -1)];
    expect(services.projects.list().map((p) => p.title)).toEqual(after);
    const [told] = services.notifications.list({ kind: "yes_passed_on" }).items;
    expect(told!.body).toContain(`Order: ${before.join(", ")} → ${after.join(", ")}`);
  });

  it("refuses a check that would run something", async () => {
    const { own } = await start();
    const checks = [{ label: "Tests", program: "make", args: ["test"] }];
    expect((await own("projects checks set", { projectId: "App", checks })).error).toContain("can only ask a tool");
  });
});
