import { ANY_MACHINE, AUTOMATION_BUNDLE_FORMAT, customAutomationKey, resolvedModeLabel } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { Services } from "../services/types.ts";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const REVIEW = "review_prs";

/** A run that failed on a task, flagged for its owner. */
function failedRun(services: Services, title = "Broken") {
  const project = services.projects.resolveOrCreate({ repository: "github.com/acme/app" }).project;
  const task = services.tasks.create({ projectId: project.id, title });
  const run = services.sail.record({
    automation: REVIEW,
    candidate: { taskId: task.id, projectId: project.id, dedupeKey: `review:${title}`, summary: `Review ${title}` },
    dryRun: false,
  })!;
  services.sail.start(run.id);
  services.sail.finish(run.id, { status: "failed", error: "The CLI ended early", needsAttention: true });
  return { project, task, run };
}

/** An automation of the user's own, off, whose script would run on their machine. */
const script = (name = "Nightly") => ({
  format: AUTOMATION_BUNDLE_FORMAT,
  version: 2,
  name,
  trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "09:00" } },
  action: { kind: "script", language: "python", body: "print('all of it')\n" },
});

describe("sail set", () => {
  const modeOf = (services: Services, projectId?: string) =>
    services.sail.scope(projectId ? "project" : "board", projectId ?? null).find((e) => e.automation === REVIEW)!;

  it("has an agent's wait, for one project, and refuses it when that changed meanwhile", async () => {
    const { services, agent, own, answer } = await commandLine();
    const { project } = failedRun(services);
    const args = { automation: REVIEW, mode: "preview", projectId: project.title };
    const asked = await agent("sail set", args);
    expect(asked.run?.question).toMatchObject({
      title: `Switch “Review PRs” to Preview in ${project.title}?`,
      facts: [{ label: "Switch", value: "off (inherited) → in Preview" }],
    });
    expect((await answer(asked)).state).toBe("done");
    expect(modeOf(services, project.id).mode).toBe("preview");

    const late = await agent("sail set", { ...args, mode: "on" });
    await own("sail set", { ...args, mode: "off" });
    expect((await answer(late)).error).toContain("was changed since this was asked");
    expect(modeOf(services, project.id).mode).toBe("off");
  });

  it("waits for a yes on the board to switch on one of the user's own, whoever asks", async () => {
    const { services, own, onMachine, machineId, answer } = await commandLine();
    services.devices.setPassesOnYes(machineId, true);
    const added = await answer(await own("automations import", { automation: script() }));
    expect(added.error).toBeNull();
    for (const run of [own, onMachine]) {
      const asked = await run("sail set", { automation: "Nightly", mode: "on" }, { saidYes: true });
      expect(asked).toMatchObject({ state: "waiting", run: { question: { always: true } } });
    }
    // Switching it off is no such thing.
    expect((await own("sail set", { automation: "Nightly", mode: "off" })).state).toBe("done");
  });

  it("refuses a yes to one of the user's own whose script or machine is another by then", async () => {
    const { services, own, answer, machineId } = await commandLine();
    const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
    await answer(await own("automations import", { automation: script(), projects: ["App"] }));
    const [custom] = services.customAutomations.list();
    const { name, trigger, filters, action } = custom!;
    const mode = () =>
      resolvedModeLabel(
        services.sail.scope("project", project.id).find((e) => e.automation === customAutomationKey(custom!.id))!,
      ).toLowerCase();
    const turnOn = async () => own("sail set", { automation: "Nightly", mode: "on", projectId: "App" });

    const asked = await turnOn();
    expect(asked.run?.question?.body).toContain("It runs a script on your machine, as you.");
    services.customAutomations.update(custom!.id, {
      name,
      trigger,
      filters,
      action: { ...action, body: "print('another')\n" } as typeof action,
    });
    expect((await answer(asked)).error).toContain("was changed since this was asked");
    expect(mode()).toBe("preview");

    const elsewhere = await turnOn();
    const engine = services.fleet.add({
      instanceId: "11111111-1111-4111-8111-111111111111",
      name: "engine",
      routes: [{ kind: "socket", deviceId: machineId }],
    });
    services.projects.update(project.id, { runOn: engine.id });
    expect((await answer(elsewhere)).error).toContain("was changed since this was asked");

    // Asked again, the yes is for what it is now.
    expect((await answer(await turnOn())).state).toBe("done");
    expect(mode()).toBe("on");
  });

  it("refuses a yes for every project once a machine on another board is another", async () => {
    const { server, services, own, answer, machineId } = await commandLine();
    const side = await server.add("Side");
    const there = server.host.readable().find((b) => b.id === side.id)!.ctx.services;
    const engine = services.fleet.add({
      instanceId: "11111111-1111-4111-8111-111111111111",
      name: "engine",
      routes: [{ kind: "socket", deviceId: machineId }],
    });
    const tool = there.projects.create({ title: "Tool", repository: "github.com/acme/tool" });
    const board = server.host.defaultId();
    const mode = () =>
      services.sail.modes().find((m) => m.scopeKind === "board" && m.automation.startsWith("custom"))?.mode;
    const added = await answer(await own("automations import", { automation: script() }, { board }));
    expect([added.error, mode()]).toEqual([null, "preview"]);

    for (const [command, args] of [
      ["sail set", { automation: "Nightly", mode: "on" }],
      ["automations approve", { automation: "Nightly" }],
    ] as const) {
      there.projects.update(tool.id, { runOn: engine.id });
      const asked = await own(command, args, { board });
      there.projects.update(tool.id, { runOn: ANY_MACHINE });
      const late = await answer(asked);
      expect([command, late.state]).toEqual([command, "failed"]);
      expect(late.error).toMatch(/changed since/);
      expect(mode()).toBe("preview");
    }
    // One that has it off is no part of what the yes is for.
    const key = customAutomationKey(services.customAutomations.list()[0]!.id);
    there.sail.setScope("project", tool.id, key, { mode: "off" });
    const asked = await own("sail set", { automation: "Nightly", mode: "on" }, { board });
    there.projects.update(tool.id, { runOn: engine.id });
    expect((await answer(asked)).error).toBeNull();
    expect(mode()).toBe("on");
  });
});

describe("automations as files", () => {
  it("adds one from a file only on a yes that showed its script, in Preview, and gives it back", async () => {
    const { services, own, answer } = await commandLine();
    const asked = await own("automations import", { automation: script() });
    expect(asked.run?.question?.texts).toContainEqual({
      label: "Its script",
      before: null,
      after: "print('all of it')\n",
    });
    expect(services.customAutomations.list()).toEqual([]);
    expect((await answer(asked)).text).toContain("in Preview");
    const { data, text } = await own("automations export", { automation: "nightly" });
    expect(JSON.parse(text)).toMatchObject({ name: "Nightly", action: { body: "print('all of it')\n" } });
    expect(data).toMatchObject({ missingSkill: null });

    const gone = await own("automations delete", { automation: "Nightly" });
    expect((await answer(gone)).text).toBe("Deleted “Nightly”.");
    expect(services.customAutomations.list()).toEqual([]);
  });

  it("refuses to delete one that was changed since the yes was asked for", async () => {
    const { services, own, answer } = await commandLine();
    await answer(await own("automations import", { automation: script() }));
    const asked = await own("automations delete", { automation: "Nightly" });
    const [custom] = services.customAutomations.list();
    const { trigger, filters, action } = custom!;
    services.customAutomations.update(custom!.id, { name: "Weekly", trigger, filters, action });
    expect((await answer(asked)).error).toContain("“Weekly” was changed since this was asked");
    expect(services.customAutomations.list()).toHaveLength(1);
  });
});
