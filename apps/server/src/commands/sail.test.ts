import { AUTOMATION_BUNDLE_FORMAT } from "@repo/contracts";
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

describe("sail runs, retry and dismiss", () => {
  it("lists runs, and shows one by the start of its id with why it failed", async () => {
    const { services, own } = await commandLine();
    const { run } = failedRun(services);
    failedRun(services, "Other");
    const list = await own("sail runs", { outcome: "failed" });
    expect(list.text).toContain(run.id.slice(0, 8));
    expect(list.text).toContain("Review PRs");
    expect(list.text.split("\n")).toHaveLength(2);
    expect((await own("sail runs", { task: "1" })).text).not.toContain("Other");
    expect((await own("sail runs", { automation: "fix prs" })).text).toBe("Sail has no such runs.");

    const one = await own("sail runs", { run: run.id.slice(0, 8) });
    expect(one.text).toContain("The CLI ended early");
    expect(one.text).toContain("#1 Broken");
    expect((await own("sail runs", { run: "ffffffff" })).error).toContain("There is no run ffffffff");
    expect((await own("sail runs", { run: run.id, search: "x" })).error).toContain("not both");
  });

  it("lists a task's runs, whatever else has its number in it, a page at a time", async () => {
    const { services, own } = await commandLine();
    failedRun(services);
    for (let i = 2; i <= 10; i += 1) failedRun(services, `Task ${i}`);
    const many = failedRun(services, "Many #1 of #11");
    for (let i = 0; i < 3; i += 1) {
      services.sail.record({
        automation: REVIEW,
        candidate: {
          taskId: many.task.id,
          projectId: many.project.id,
          dedupeKey: `more-${i}`,
          summary: `Again #1 ${i}`,
        },
        dryRun: false,
      });
    }
    const of = async (args: Record<string, unknown>) =>
      (await own("sail runs", args)).data as { runs: Array<{ task: { number: string } }>; next: string | null };
    expect(await of({ task: "1", limit: 2 })).toMatchObject({ runs: [{}], next: null });
    const first = await of({ task: "11", limit: 3 });
    expect(first.runs).toHaveLength(3);
    expect(await of({ task: "11", limit: 3, after: first.next })).toMatchObject({ runs: [{}], next: null });
    expect((await of({ task: "11", search: "Again" })).runs).toHaveLength(3);
  });

  it("goes on after a page", async () => {
    const { services, own } = await commandLine();
    for (const title of ["One", "Two", "Three"]) failedRun(services, title);
    const first = await own("sail runs", { limit: 2 });
    const { next } = first.data as { next: string };
    expect(first.text).toContain(`--after ${next}`);
    expect((await own("sail runs", { limit: 2, after: next })).data).toMatchObject({ runs: [{}], next: null });
  });

  it("lets an agent retry or dismiss one at once, on whichever board has it", async () => {
    const { server, services, agent } = await commandLine();
    await server.add("Side");
    const { run } = failedRun(services);
    const other = failedRun(services, "Other");
    expect((await agent("sail dismiss", { run: other.run.id.slice(0, 8) })).state).toBe("done");
    expect(services.sail.run(other.run.id).dismissedAt).not.toBeNull();
    expect((await agent("sail retry", { run: run.id })).text).toContain("next pass");
    expect((await agent("sail retry", { run: run.id })).error).toContain("already been retried");
  });
});

describe("sail set", () => {
  const modeOf = (services: Services, projectId?: string) =>
    services.sail.scope(projectId ? "project" : "board", projectId ?? null).find((e) => e.automation === REVIEW)!;

  it("switches one on and changes a setting at once for the owner, and shows both sides", async () => {
    const { server, services, own } = await commandLine();
    // It is for every board, so it is no guess with two.
    await server.add("Side");
    const did = await own("sail set", { automation: "Review PRs", mode: "on", set: ["rounds=3", "reviewDrafts=on"] });
    expect(did).toMatchObject({ state: "done", error: null });
    expect(did.text).toMatch(/Switch: off \(its default\) → on/);
    expect(did.text).toMatch(/Rounds per PR: \d+ \(its default\) → 3/);
    expect(modeOf(services)).toMatchObject({ mode: "on", config: { rounds: 3, reviewDrafts: true } });

    const back = await own("sail set", { automation: REVIEW, set: ["rounds=none"] });
    expect(back.text).toContain("Rounds per PR: 3 → its default");
    expect(modeOf(services).config).toEqual({ reviewDrafts: true });
  });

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

  it("refuses what makes no change or no sense, naming what it takes", async () => {
    const { own } = await commandLine();
    const refusal = async (args: Record<string, unknown>) =>
      (await own("sail set", { automation: REVIEW, ...args })).error;
    expect(await refusal({})).toContain("Say what to change");
    expect(await refusal({ mode: "inherit" })).toContain("already");
    expect(await refusal({ set: ["rounds"] })).toContain("name=value");
    expect(await refusal({ set: ["rounds=lots"] })).toContain("a number from 1 to 10");
    expect(await refusal({ set: ["rounds=99"] })).toMatch(/^rounds takes a number from 1 to 10.*, not "99"$/);
    expect(await refusal({ set: ["laps=3"] })).toContain("It has: ");
    expect(await refusal({ automation: "Nope", mode: "on" })).toContain("`automations list` has them");
    expect(await refusal({ automation: "recurring", mode: "off" })).toContain("has no switch");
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

  it("refuses a file that is none, and an input it hasn't", async () => {
    const { own } = await commandLine();
    expect((await own("automations import", { automation: { name: "x" } })).error).toContain("isn't a");
    expect((await own("automations import", { automation: script(), inputs: { hours: "1" } })).error).toContain(
      "no input or tool slot called hours",
    );
  });

  it("lists every automation, and the settings of one", async () => {
    const { own } = await commandLine();
    expect((await own("automations list")).text).toMatch(/Review PRs +off +review_prs/);
    const one = await own("automations list", { automation: "Review PRs" });
    expect(one.text).toMatch(/rounds +\d+ +default +Rounds per PR: a number from 1 to 10 \(rounds\)/);
  });
});

describe("recurring", () => {
  it("adds, changes, switches off and deletes a rule, for an agent too", async () => {
    const { server, services, agent, own } = await commandLine();
    await server.add("Side");
    const { project } = failedRun(services);
    const added = await agent("recurring add", {
      name: "Audit",
      projectId: project.title,
      title: "Audit {{date}}",
      on: ["monday"],
      at: "09:00",
    });
    expect(added.text).toContain("Mondays at 09:00");
    const edited = await agent("recurring edit", { rule: "audit", switch: "off", at: "07:30" });
    expect(edited.text).toContain("Mondays at 07:30, off");
    expect((await agent("recurring edit", { rule: "Audit", every: 14 })).text).toContain("Every 14 days at 07:30");
    expect((await own("recurring list")).text).toContain("Audit");
    expect((await agent("recurring edit", { rule: "Audit", every: 2, on: ["friday"] })).error).toContain("not both");
    expect((await agent("recurring edit", { rule: "Audit" })).error).toBe("Say what to change");
    expect((await agent("recurring delete", { rule: "Audit" })).state).toBe("done");
    expect(services.recurring.list(project.id)).toEqual([]);
    expect((await agent("recurring delete", { rule: "Audit" })).error).toContain("There is no rule Audit");
  });
});
