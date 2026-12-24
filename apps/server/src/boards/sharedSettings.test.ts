import { brandEnv, customAutomationKey, type AppSettings, type BoardEvent } from "@repo/contracts";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AppContext } from "../app.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { asRequester } from "../services/requester.ts";
import { asOwner } from "../test/signIn.ts";
import { LOCAL_SIGN_IN } from "../test/serverConfig.ts";
import { openServerStore } from "./store.ts";

// One set of settings, automations and skills for every board of a server (ADR 0050).

const TIMEOUT = { timeout: 60_000 };
const SCRIPT = {
  trigger: { kind: "status_change", to: "done" },
  filters: { labels: [], excludeLabels: [] },
  action: { kind: "shell", command: "true" },
} as const;

const contextOf = (s: BoardsServer, id: string) =>
  s.host.readable().find((b) => b.id === id)!.ctx as AppContext & { db: Db };
const servicesOf = (s: BoardsServer, id: string) => contextOf(s, id).services;
/** The events a board's open pages get from now on. */
const heardOn = (ctx: AppContext): BoardEvent["type"][] => {
  const heard: BoardEvent["type"][] = [];
  ctx.bus.subscribe((event) => heard.push(event.type));
  return heard;
};
const automation = (s: BoardsServer, id: string, name: string, command = "true") =>
  servicesOf(s, id).customAutomations.create({ name, ...SCRIPT, action: { kind: "shell", command } } as never);
const project = (s: BoardsServer, id: string, title: string) =>
  servicesOf(s, id).projects.create({ title, workspaceRoot: null } as never);

/** A server with two boards, `main` and `side`. */
async function twoBoards() {
  const s = await boardsServer({ role: "cortex", signIn: LOCAL_SIGN_IN });
  const side = (await s.add("Side")).id;
  return { s, main: s.host.defaultId(), side };
}

afterEach(stopServers);

describe("the settings of a server's boards", TIMEOUT, () => {
  it("are changed on one board and seen on every other, an archived one too", async () => {
    const { s, main, side } = await twoBoards();
    const shelved = (await s.add("Shelved")).id;
    await s.host.archive(shelved);
    const [there, away] = [heardOn(contextOf(s, side)), heardOn(contextOf(s, shelved))];
    await s.json(`/b/${main}/api/settings`, { method: "PATCH", json: { autoReview: true, t3Token: "secret" } });
    for (const id of [main, side, shelved]) {
      expect(await s.json<AppSettings>(`/b/${id}/api/settings`)).toMatchObject({ autoReview: true, t3TokenSet: true });
    }
    expect([there, away]).toEqual([["settings.changed"], ["settings.changed"]]);
    // Its own pages can't change them: nothing on it can be written.
    const refused = await s.request(`/b/${shelved}/api/settings`, { method: "PATCH", json: { autoReview: false } });
    expect(refused.status).toBe(409);
    expect(servicesOf(s, main).settings.get().autoReview).toBe(true);
  });

  it("change with the board's own in one go, or not at all", async () => {
    const { s, main, side } = await twoBoards();
    const view = { id: "a", name: "Mine", filters: {} };
    const heard = heardOn(contextOf(s, side));
    // The views, written after it, are refused for sharing a name.
    expect(() =>
      servicesOf(s, main).settings.update({ autoReview: true, savedViews: [view, { ...view, id: "b" }] }),
    ).toThrow(/already exists/);
    expect(servicesOf(s, main).settings.get().autoReview).toBe(false);
    expect(heard).toEqual([]);
    servicesOf(s, main).settings.update({ autoReview: true, savedViews: [view] });
    expect(servicesOf(s, side).settings.get()).toMatchObject({ autoReview: true, savedViews: [] });
  });

  it("are the same after a restart", async () => {
    const { s, main, side } = await twoBoards();
    servicesOf(s, side).settings.update({
      trashRetentionDays: 3,
      savedViews: [{ id: "a", name: "Mine", filters: {} }],
    });
    const again = await s.restart();
    expect(servicesOf(again, main).settings.get()).toMatchObject({ trashRetentionDays: 3, savedViews: [] });
    expect(servicesOf(again, side).settings.get().savedViews).toHaveLength(1);
  });

  it("show the reviewed cards of every board again when the round limit changes", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { tasks } = servicesOf(s, side);
    const task = tasks.create({
      projectId: at.id,
      title: "Reviewed",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    const now = new Date().toISOString();
    contextOf(s, side).db.exec(`INSERT INTO task_reviews
      (id, task_id, round, cycle, status, trigger, opened_by, created_at, updated_at)
      VALUES ('r', '${task.id}', 1, 1, 'submitted', 'move', 'user', '${now}', '${now}')`);
    const heard = heardOn(contextOf(s, side));
    servicesOf(s, main).settings.update({ reviewMaxRounds: 7 });
    expect(heard).toContain("task.upserted");

    // An archived one too, whose pages are open to read.
    await s.host.archive(side);
    const cards: number[] = [];
    contextOf(s, side).bus.subscribe((event) => {
      if (event.type === "task.upserted" && event.task.id === task.id) cards.push(event.task.review!.maxRounds);
    });
    servicesOf(s, main).settings.update({ reviewMaxRounds: 3 });
    expect(cards).toEqual([3]);
  });

  it("show every board that a suggestion is out of date once its prompt, or its use, changes on another", async () => {
    const { s, main, side } = await twoBoards();
    const agent = (prompt: string) => ({ name: "Notes", ...SCRIPT, action: { kind: "agent", prompt } }) as never;
    const { id } = servicesOf(s, main).customAutomations.create(agent("Write the notes."));
    const { suggestions } = servicesOf(s, side);
    const { key, hash } = suggestions.read(`automation:${id}`);
    suggestions.suggest({ target: key, baseHash: hash, proposed: "Write short notes.", rationale: "Shorter" }, "codex");
    const now = () => servicesOf(s, side).suggestions.list().items[0]!.current;
    const said = (change: () => unknown) => {
      const heard = [heardOn(contextOf(s, side)), heardOn(contextOf(s, main))];
      change();
      return heard.map((events) => events.filter((type) => type === "suggestions.changed").length);
    };
    expect(now()).toBe("same");
    const { customAutomations, settings } = servicesOf(s, main);
    expect(said(() => customAutomations.update(id, agent("Write the notes, with dates.")))).toEqual([1, 1]);
    expect(now()).toBe("changed");
    expect(said(() => settings.update({ trashRetentionDays: 9 }))).toEqual([0, 0]);

    // An archived one's pages are open to read, so they hear of it as well.
    await s.host.archive(side);
    expect(said(() => customAutomations.delete(id))).toEqual([1, 1]);
    expect(now()).toBe("missing");
    const own = { source: "global" as const, name: "side", path: "~/.claude/skills/side/SKILL.md" };
    expect(said(() => servicesOf(s, main).skills.add({ body: "---\nname: side\n---\n\nReview it.\n" }))).toEqual([
      1, 1,
    ]);
    expect(said(() => settings.update({ reviewSkill: own }))).toEqual([1, 1]);
  });
});

describe("Sail on a server with several boards", TIMEOUT, () => {
  it("switches an automation on for every board's projects, each from now", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { id } = automation(s, main, "Notes");
    const key = customAutomationKey(id);
    const armed = () => servicesOf(s, side).customAutomations.get(id).armedProjects[at.id];
    // A new one is in Preview everywhere, which starts it on the other board as well.
    const first = armed();
    expect(first).toBeDefined();
    const heard = heardOn(contextOf(s, side));
    await new Promise((resolve) => setTimeout(resolve, 5));
    servicesOf(s, main).sail.setScope("board", null, key, { mode: "on" });
    expect(servicesOf(s, side).sail.modes()).toMatchObject([{ scopeKind: "board", automation: key, mode: "on" }]);
    expect(armed()! > first!).toBe(true);
    expect(heard).toContain("sail.changed");
    // An edit of its settings alone holds nothing back.
    const now = armed();
    servicesOf(s, main).sail.setScope("board", null, key, { config: {} });
    expect(armed()).toBe(now);
  });

  it("keeps a project's own switch over the one for every board", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    servicesOf(s, side).sail.setScope("project", at.id, "start_planned", { mode: "off" });
    servicesOf(s, main).sail.setScope("board", null, "start_planned", { mode: "on" });
    const { sail } = servicesOf(s, side);
    const onIn = (projectId: string) =>
      sail.scope("project", projectId).find((e) => e.automation === "start_planned")!.enabled;
    expect(onIn(at.id)).toBe(false);
    expect(onIn(servicesOf(s, side).projects.findGeneral()!.id)).toBe(true);
    // It is that board's alone.
    expect(servicesOf(s, main).sail.modes()).toHaveLength(1);
  });

  it("says where another board's projects and epics have an automation on themselves", async () => {
    const { s, main, side } = await twoBoards();
    const { sail, projects, tasks } = servicesOf(s, side);
    const [one, two] = [project(s, side, "One"), project(s, side, "Two")];
    const elsewhere = () => servicesOf(s, main).sail.overview().elsewhere;
    expect(elsewhere()).toEqual([]);
    const heard = heardOn(contextOf(s, main));
    sail.setScope("project", one.id, "start_planned", { mode: "preview" });
    expect(elsewhere()).toEqual([{ automation: "start_planned", board: "Side", preview: true }]);
    expect(heard).toEqual(["sail.changed"]);
    sail.setScope("project", two.id, "start_planned", { mode: "on" });
    expect(elsewhere()).toEqual([{ automation: "start_planned", board: "Side", preview: false }]);
    // Its settings, and a switch that was off going back to Inherit, change nothing the other boards show.
    heard.length = 0;
    sail.setScope("project", two.id, "start_planned", { config: {} });
    sail.setScope("project", one.id, "review_prs", { mode: "off" });
    sail.setScope("project", one.id, "review_prs", { mode: "inherit" });
    expect(heard).toEqual([]);
    // Switched off for every board it still runs there, and is never said of the board that has it.
    servicesOf(s, main).sail.setScope("board", null, "start_planned", { mode: "on" });
    servicesOf(s, main).sail.setScope("board", null, "start_planned", { mode: "inherit" });
    expect(elsewhere()).toMatchObject([{ board: "Side", preview: false }]);
    expect(sail.overview().elsewhere).toEqual([]);

    sail.setScope("project", one.id, "start_planned", { mode: "inherit" });
    projects.update(two.id, { archived: true });
    expect(elsewhere()).toEqual([]);
    const epic = tasks.create({ projectId: one.id, title: "Epic", kind: "epic" } as never);
    sail.setScope("epic", epic.id, "start_planned", { mode: "on" }, one.id);
    expect(elsewhere()).toEqual([{ automation: "start_planned", board: "Side", preview: false }]);
    // Nothing runs on an archived board.
    await s.host.archive(side);
    expect(elsewhere()).toEqual([]);
  });

  it("tells the other boards when what their projects have on changes without a switch being written", async () => {
    const { s, main, side } = await twoBoards();
    const { sail, projects, tasks } = servicesOf(s, side);
    const [one, two] = [project(s, side, "One"), project(s, side, "Two")];
    const epic = tasks.create({ projectId: two.id, title: "Epic", kind: "epic" } as never);
    sail.setScope("project", one.id, "start_planned", { mode: "on" });
    sail.setScope("epic", epic.id, "auto_archive", { mode: "on" }, two.id);
    const heard = heardOn(contextOf(s, main));
    const told = (write: () => unknown) => {
      heard.length = 0;
      write();
      return heard.filter((type) => type === "sail.changed").length;
    };
    expect(told(() => projects.update(one.id, { archived: true }))).toBe(1);
    expect(told(() => projects.update(one.id, { archived: false }))).toBe(1);
    expect(told(() => tasks.delete([epic.id], {}, "user"))).toBe(1);
    expect(told(() => tasks.restore([epic.id], "user"))).toBe(1);
    expect(told(() => projects.delete(one.id))).toBe(1);
    expect(servicesOf(s, main).sail.overview().elsewhere).toEqual([
      { automation: "auto_archive", board: "Side", preview: false },
    ]);
    // Neither does a project with no switch of its own, nor anything else on that board.
    expect(told(() => projects.update(two.id, { title: "Three" }))).toBe(0);
    expect(told(() => tasks.create({ projectId: two.id, title: "Task" }))).toBe(0);
    // A backup restored there is written past `core.write`.
    expect(
      told(() => {
        const { db, bus } = contextOf(s, side);
        createRepos(db).sailSettings.delete("epic", epic.id, "auto_archive");
        bus.publish({ type: "board.reset" });
      }),
    ).toBe(1);
  });

  it("pauses on every board, and starts them all afresh when that is lifted", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { id } = automation(s, main, "Notes");
    servicesOf(s, main).sail.setPaused(true);
    expect(servicesOf(s, side).sail.status().paused).toBe(true);
    const before = servicesOf(s, side).customAutomations.get(id).armedProjects[at.id]!;
    await new Promise((resolve) => setTimeout(resolve, 5));
    servicesOf(s, side).sail.setPaused(false);
    expect(servicesOf(s, main).sail.status().paused).toBe(false);
    const { armedProjects } = servicesOf(s, main).customAutomations.get(id);
    expect(armedProjects[at.id]! > before).toBe(true);
    expect(armedProjects[servicesOf(s, main).projects.findGeneral()!.id]! > before).toBe(true);
  });

  it("clears a deleted automation's switches on every board, an archived one's once it is restored", async () => {
    const { s, main, side } = await twoBoards();
    const shelved = (await s.add("Shelved")).id;
    const { id } = automation(s, main, "Notes");
    const kept = automation(s, main, "Kept");
    for (const board of [side, shelved]) {
      const at = project(s, board, "Tool");
      for (const custom of [id, kept.id]) {
        servicesOf(s, board).sail.setScope("project", at.id, customAutomationKey(custom), { mode: "off" });
      }
    }
    const left = (board: string) =>
      createRepos(contextOf(s, board).db)
        .sailSettings.all()
        .map((row) => row.automation);
    await s.host.archive(shelved);
    servicesOf(s, main).customAutomations.delete(id);
    expect(left(side)).toEqual([customAutomationKey(kept.id)]);
    expect(left(shelved)).toHaveLength(2);
    await s.host.restore(shelved);
    expect(left(shelved)).toEqual([customAutomationKey(kept.id)]);
  });

  it("starts a board afresh that was archived when something was switched on", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    await s.host.archive(side);
    const { id } = automation(s, main, "Notes");
    expect(servicesOf(s, main).customAutomations.get(id).armedProjects[at.id]).toBeUndefined();
    await s.host.restore(side);
    expect(servicesOf(s, side).customAutomations.get(id).armedProjects[at.id]).toBeDefined();
  });

  it("has a skill on every board, and drops a machine's choice of one that is deleted", async () => {
    const { s, main, side } = await twoBoards();
    const heard = heardOn(contextOf(s, side));
    servicesOf(s, main).skills.add({ body: "---\nname: notes\ndescription: Take notes\n---\nTake notes." });
    expect(servicesOf(s, side).skills.get("notes").source).toBe("user");
    expect(heard).toEqual(["suggestions.changed", "skills.changed"]);
    servicesOf(s, side).skills.remove("notes");
    expect(servicesOf(s, main).skills.find("notes")).toBeNull();
  });
});

describe("what an agent asks for on an automation, on a server with several boards", TIMEOUT, () => {
  const by = { kind: "client", id: null, name: "claude-code" } as const;
  const draft = (over: object = {}) => ({ automation: { name: "Notes", ...SCRIPT, ...over } }) as never;
  const unread = (s: BoardsServer, id: string) => servicesOf(s, id).notifications.list().unread;

  it("is said yes to where its projects are", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { automationId, projects } = asRequester(by, () =>
      servicesOf(s, side).automationRequests.propose(draft(), { projectIds: [at.id] }),
    );
    expect(projects.map((p) => p.title)).toEqual(["Tool"]);
    const there = servicesOf(s, main).automationRequests.get(automationId)!;
    expect(there.refusal).toBe('It is for projects of the board "Side": say yes to it there');
    expect(() => asOwner(() => servicesOf(s, main).automationRequests.approve(automationId, there.version))).toThrow(
      /say yes to it there/,
    );
    const here = servicesOf(s, side).automationRequests.get(automationId)!;
    asOwner(() => servicesOf(s, side).automationRequests.approve(automationId, here.version));
    expect(servicesOf(s, side).sail.modes()).toMatchObject([{ scopeKind: "project", scopeId: at.id, mode: "on" }]);
    // On there, so nothing waits here either.
    expect(servicesOf(s, main).automationRequests.get(automationId)).toBeNull();
  });

  it("is answered on any board when it is for every project, and marked read where it was asked", async () => {
    const { s, main, side } = await twoBoards();
    const { automationId } = asRequester(by, () => servicesOf(s, side).automationRequests.propose(draft()));
    expect(unread(s, side)).toBe(1);
    const request = servicesOf(s, main).automationRequests.get(automationId)!;
    expect(request).toMatchObject({ everywhere: true, boards: ["Side"], refusal: null });
    asOwner(() => servicesOf(s, main).automationRequests.approve(automationId, request.version));
    expect(unread(s, side)).toBe(0);
    expect(servicesOf(s, side).sail.modes()).toMatchObject([{ scopeKind: "board", mode: "on" }]);
  });

  it("names the board a change to it takes effect on", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { id } = servicesOf(s, side).customAutomations.create({
      name: "Notes",
      ...SCRIPT,
      projectIds: [at.id],
    } as never);
    asRequester(by, () =>
      servicesOf(s, side).automationRequests.propose({
        ...(draft({ action: { kind: "shell", command: "false" } }) as object),
        replaces: id,
      } as never),
    );
    expect(servicesOf(s, main).automationRequests.get(id)).toMatchObject({
      kind: "change",
      live: true,
      projects: [],
      boards: ["Side"],
    });
  });

  describe("goes back where it was last on, never to every project of every board instead", TIMEOUT, () => {
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    /** One that is on in a project of Side alone, and what each board would offer. */
    const onInTool = async () => {
      const boards = await twoBoards();
      const { s, main, side } = boards;
      const at = project(s, side, "Tool");
      const { id } = servicesOf(s, side).customAutomations.create({
        name: "Notes",
        ...SCRIPT,
        projectIds: [at.id],
      } as never);
      const key = customAutomationKey(id);
      const set = (board: string, projectId: string | null, mode: "on" | "preview" | "off" | "inherit") =>
        servicesOf(s, board).sail.setScope(projectId ? "project" : "board", projectId, key, { mode });
      set(side, at.id, "on");
      const request = (board: string) => servicesOf(s, board).automationRequests.get(id);
      expect([request(main), request(side)]).toEqual([null, null]);
      return { ...boards, at, id, set, request };
    };
    const THERE = 'It is for projects of the board "Side": say yes to it there';
    const GONE = "Where it was on is archived or gone: switch it on where you want it in Settings → Automations";

    it("when that project is archived, switched off before or not", async () => {
      const { s, main, side, at, set, request } = await onInTool();
      servicesOf(s, side).projects.update(at.id, { archived: true });
      expect(request(main)).toMatchObject({ everywhere: false, refusal: THERE });
      expect(request(side)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
      servicesOf(s, side).projects.update(at.id, { archived: false });
      expect([request(main), request(side)]).toEqual([null, null]);
      set(side, at.id, "off");
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
      servicesOf(s, side).projects.update(at.id, { archived: true });
      expect(request(main)).toMatchObject({ refusal: THERE });
      expect(request(side)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
    });

    it("when that project is deleted, or its board is archived", async () => {
      const { s, main, side, at, request } = await onInTool();
      await s.host.archive(side);
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], boards: [], refusal: GONE });
      await s.host.restore(side);
      servicesOf(s, side).projects.delete(at.id);
      for (const board of [main, side])
        expect(request(board)).toMatchObject({ everywhere: false, projects: [], boards: [], refusal: GONE });
    });

    it("unless every project had it since", async () => {
      const { main, side, at, set, request } = await onInTool();
      set(side, at.id, "inherit");
      await later();
      set(main, null, "on");
      set(main, null, "off");
      for (const board of [main, side]) expect(request(board)).toMatchObject({ everywhere: true, refusal: null });
      // On by itself there after that, it is that project's again.
      await later();
      set(side, at.id, "on");
      set(side, at.id, "off");
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: THERE });
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
    });

    it("unless every project had it after that project or epic was archived", async () => {
      const { s, main, side, at, id, set, request } = await onInTool();
      const services = servicesOf(s, side);
      const everywhere = async () => {
        await later();
        set(main, null, "on");
        await later();
        set(main, null, "off");
        for (const board of [main, side]) expect(request(board)).toMatchObject({ everywhere: true, refusal: null });
      };
      // Its own switch stays on, or in Preview, through all of it.
      services.projects.update(at.id, { archived: true });
      await everywhere();
      services.projects.update(at.id, { archived: false });
      set(side, at.id, "preview");
      services.projects.update(at.id, { archived: true });
      await everywhere();
      services.projects.update(at.id, { archived: false });
      set(side, at.id, "inherit");

      const epic = services.tasks.create({ projectId: at.id, title: "Checkout", kind: "epic" });
      services.sail.setScope("epic", epic.id, customAutomationKey(id), { mode: "on" }, at.id);
      services.tasks.update(epic.id, { archived: true }, "user");
      await everywhere();
      services.tasks.update(epic.id, { archived: false }, "user");
      services.tasks.delete([epic.id], {}, "user");
      await everywhere();
    });

    it("when every project had it before that one did by itself, whatever becomes of that one", async () => {
      const { s, main, side, at, id, set, request } = await onInTool();
      const nowhere = { everywhere: false, projects: [], boards: [], refusal: GONE };
      const everyProject = async (mode: "on" | "preview") => {
        await later();
        set(main, null, mode);
        await later();
        set(main, null, "off");
        await later();
      };
      set(side, at.id, "inherit");
      await everyProject("on");
      expect(request(main)).toMatchObject({ everywhere: true, refusal: null });
      set(side, at.id, "on");
      set(side, at.id, "off");
      expect(request(main)).toMatchObject({ everywhere: false, refusal: THERE });
      await s.host.archive(side);
      expect(request(main)).toMatchObject(nowhere);
      await s.host.restore(side);
      expect(request(main)).toMatchObject({ everywhere: false, refusal: THERE });

      // Every project's again once they all had it since, and Tool's when its own switch outlasts theirs.
      await everyProject("on");
      for (const board of [main, side]) expect(request(board)).toMatchObject({ everywhere: true, refusal: null });
      set(side, at.id, "on");
      await everyProject("on");
      servicesOf(s, side).projects.delete(at.id);
      for (const board of [main, side]) expect(request(board)).toMatchObject(nowhere);

      // Only previewed everywhere since: a yes then would switch on more than was on.
      await everyProject("preview");
      for (const board of [main, side]) expect(request(board)).toMatchObject(nowhere);
      const again = await s.restart();
      expect(servicesOf(again, main).automationRequests.get(id)).toMatchObject(nowhere);
    });

    it("when that was before the server kept where, as it starts on this version", async () => {
      const { s, main, side, at, id, set, request } = await onInTool();
      set(side, at.id, "inherit");
      set(main, null, "on");
      set(main, null, "off");
      await later();
      set(side, at.id, "on");
      set(side, at.id, "off");
      expect(request(main)).toMatchObject({ refusal: THERE });
      const { store } = s.host;
      store.write(() => store.settings.delete("sailLastPlaces"));
      const again = await s.restart();
      servicesOf(again, side).projects.delete(at.id);
      for (const board of [main, side]) {
        const there = servicesOf(again, board).automationRequests.get(id);
        expect(there).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
      }
    });

    it.each([
      ["every project had it", true],
      ["it was on nowhere else", false],
    ])("not to a project it was only previewed in before that, though %s in between", async (_, between) => {
      const { s, main, side } = await twoBoards();
      const [site, tool] = [project(s, main, "Site"), project(s, side, "Tool")];
      const { id } = servicesOf(s, main).customAutomations.create({
        name: "Notes",
        ...SCRIPT,
        projectIds: [site.id],
      } as never);
      const set = (board: string, projectId: string | null, mode: "on" | "off" | "inherit") =>
        servicesOf(s, board).sail.setScope(projectId ? "project" : "board", projectId, customAutomationKey(id), {
          mode,
        });
      const request = (board: string) => servicesOf(s, board).automationRequests.get(id);
      set(main, site.id, "inherit");
      await later();
      if (between) {
        set(main, null, "on");
        set(main, null, "off");
        await later();
      }
      set(side, tool.id, "on");
      set(side, tool.id, "off");
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: THERE });
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
      await s.host.archive(side);
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
      await s.host.restore(side);
      servicesOf(s, side).projects.delete(tool.id);
      for (const board of [main, side])
        expect(request(board)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
      // On there for real since, it is Site's.
      set(main, site.id, "on");
      set(main, site.id, "off");
      expect(request(main)).toMatchObject({ everywhere: false, projects: [{ title: "Site" }], refusal: null });
      expect(request(side)).toMatchObject({
        everywhere: false,
        projects: [],
        refusal: 'It is for projects of the board "Main": say yes to it there',
      });
    });

    it.each([
      ["switched off", "off"],
      ["left on", "on"],
    ] as const)("not to the whole project after an epic of it alone, %s, is gone", async (_, last) => {
      const { s, main, side, at, id, set, request } = await onInTool();
      const { sail, tasks } = servicesOf(s, side);
      const epic = tasks.create({ projectId: at.id, title: "Checkout", kind: "epic" });
      const setEpic = (mode: "on" | "off") => sail.setScope("epic", epic.id, customAutomationKey(id), { mode }, at.id);
      set(side, at.id, "off");
      await later();
      setEpic("on");
      setEpic("off");
      expect(request(side)).toMatchObject({ projects: [{ title: "Tool", epics: ["Checkout"] }], refusal: null });
      setEpic(last);
      const nowhere = { everywhere: false, projects: [], refusal: GONE };
      tasks.delete([epic.id], {}, "user");
      expect(request(side)).toMatchObject(nowhere);
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: THERE });
      tasks.purge([epic.id], "user");
      // Nor by a later write, which finds the project's older switch alone.
      tasks.create({ projectId: at.id, title: "Another" });
      for (const board of [main, side]) expect(request(board)).toMatchObject(nowhere);
      set(side, at.id, "on");
      set(side, at.id, "off");
      const [offered] = request(side)!.projects;
      expect(offered).toMatchObject({ title: "Tool" });
      expect(offered).not.toHaveProperty("epics");
    });

    it("to that project after it went from On to Preview, though every project had it before", async () => {
      const { main, side, at, set, request } = await onInTool();
      set(side, at.id, "inherit");
      set(main, null, "on");
      set(main, null, "off");
      await later();
      for (const mode of ["on", "preview", "off"] as const) set(side, at.id, mode);
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: THERE });
    });

    it("after that project's board is restored alone on another server, from a backup", async () => {
      const { s, main, side, at, id, set, request } = await onInTool();
      set(side, at.id, "inherit");
      const site = project(s, main, "Site");
      set(main, null, "on");
      set(main, null, "off");
      await later();
      set(main, site.id, "on");
      set(main, site.id, "off");
      servicesOf(s, main).projects.delete(site.id);
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
      const dump = servicesOf(s, main).backup.dump();
      const other = await boardsServer({ role: "cortex", signIn: LOCAL_SIGN_IN });
      const services = servicesOf(other, other.host.defaultId());
      services.backup.restoreBoard(dump, { attachmentsFrom: null });
      expect(services.automationRequests.get(id)).toMatchObject({ everywhere: false, projects: [], refusal: GONE });
    });

    it("to the open project it was on in, not to one in Preview that is archived", async () => {
      const { s, side, at, set, request } = await onInTool();
      const other = project(s, side, "Other");
      set(side, at.id, "preview");
      servicesOf(s, side).projects.update(at.id, { archived: true });
      set(side, other.id, "on");
      set(side, other.id, "off");
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Other" }], refusal: null });
    });

    it("on each board where it was, one in Preview on both too", async () => {
      const { s, main, side, at, id, set, request } = await onInTool();
      const here = project(s, main, "Site");
      set(side, at.id, "preview");
      expect(request(main)).toMatchObject({ everywhere: false, projects: [], refusal: THERE });
      set(main, here.id, "preview");
      expect(request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
      const { version, ...asked } = request(main)!;
      expect(asked).toMatchObject({ everywhere: false, projects: [{ title: "Site" }], refusal: null });
      asOwner(() => servicesOf(s, main).automationRequests.approve(id, version));
      expect(request(main)).toBeNull();
      // Side's own is still in Preview, and a yes there is still to give.
      expect(request(side)).toMatchObject({ projects: [{ title: "Tool" }], refusal: null });
    });

    it("everywhere when it is in Preview everywhere, with one project in Preview by itself", async () => {
      const { main, side, at, set, request } = await onInTool();
      set(side, at.id, "preview");
      set(main, null, "preview");
      for (const board of [main, side]) expect(request(board)).toMatchObject({ everywhere: true, refusal: null });
    });
  });

  it("starts from now in every board's projects that get the last variable it needs", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const { id } = automation(s, main, "Notes", `echo $${brandEnv("VAR_CHANNEL")}`);
    const armed = () => servicesOf(s, side).customAutomations.get(id).armedProjects[at.id]!;
    const before = armed();
    await new Promise((resolve) => setTimeout(resolve, 5));
    servicesOf(s, main).settings.update({ automationVariables: [{ name: "channel", value: "general" }] });
    expect(armed() > before).toBe(true);
  });
});

describe("a backup of a board, on a server that shares its settings", TIMEOUT, () => {
  /** Settings, an automation on for every project and a skill, as every board has them. */
  const have = (s: BoardsServer, id: string) => ({
    days: servicesOf(s, id).settings.get().trashRetentionDays,
    automations: servicesOf(s, id)
      .customAutomations.list()
      .map((custom) => custom.name),
    skills: servicesOf(s, id)
      .skills.list()
      .flatMap((skill) => (skill.source === "user" ? [skill.name] : [])),
    everywhere: servicesOf(s, id)
      .sail.modes()
      .filter((row) => row.scopeKind === "board").length,
  });
  const fill = (s: BoardsServer, id: string) => {
    const custom = automation(s, id, "Notes");
    servicesOf(s, id).sail.setScope("board", null, customAutomationKey(custom.id), { mode: "on" });
    servicesOf(s, id).settings.update({ trashRetentionDays: 3 });
    servicesOf(s, id).skills.add({ body: "---\nname: notes\ndescription: Take notes\n---\nTake notes." });
    return custom.id;
  };
  const change = (s: BoardsServer, id: string, custom: string) => {
    servicesOf(s, id).customAutomations.delete(custom);
    servicesOf(s, id).skills.remove("notes");
    servicesOf(s, id).settings.update({ trashRetentionDays: 30, t3Token: "newer" });
    servicesOf(s, id).sail.setPaused(true);
  };
  const filled = { days: 3, automations: ["Notes"], skills: ["notes"], everywhere: 1 };
  const changed = { days: 30, automations: [], skills: [], everywhere: 0 };

  it("has them, and a restore of the only board brings them back, with a copy of what it replaced", async () => {
    const s = await boardsServer({ role: "cortex", signIn: LOCAL_SIGN_IN });
    const main = s.host.defaultId();
    const custom = fill(s, main);
    const dump = servicesOf(s, main).backup.dump();
    change(s, main, custom);
    expect(have(s, main)).toEqual(changed);
    const heard = heardOn(contextOf(s, main));
    const { safetyCopy } = servicesOf(s, main).backup.restoreBoard(dump, { attachmentsFrom: null });
    expect(have(s, main)).toEqual(filled);
    expect(heard).toContain("board.reset");
    // What a backup never carries stays: a secret, and Pause Sail.
    expect(servicesOf(s, main).settings.get().t3TokenSet).toBe(true);
    expect(servicesOf(s, main).sail.status().paused).toBe(true);
    const copy = openDatabase(safetyCopy!);
    expect(createRepos(copy).settings.get("trashRetentionDays")).toBe(30);
    expect(createRepos(copy).sailCustom.all()).toEqual([]);
    copy.close();
  });

  it("has them, and a restore leaves them alone when the server has another board, an archived one too", async () => {
    const { s, main, side } = await twoBoards();
    const custom = fill(s, main);
    const at = project(s, side, "Tool");
    servicesOf(s, side).sail.setScope("project", at.id, customAutomationKey(custom), { mode: "off" });
    const dump = servicesOf(s, side).backup.dump();
    change(s, main, custom);
    servicesOf(s, side).projects.update(at.id, { title: "Renamed" });
    await s.host.archive(main);
    servicesOf(s, side).backup.restoreBoard(dump, { attachmentsFrom: null });
    expect(servicesOf(s, side).projects.get(at.id).title).toBe("Tool");
    expect(have(s, side)).toEqual(changed);
    expect(have(s, main)).toEqual(changed);
    // The backup's switch of an automation that is gone goes too.
    expect(servicesOf(s, side).sail.modes()).toEqual([]);
  });

  it("changes neither database when the restore fails", async () => {
    const s = await boardsServer({ role: "cortex", signIn: LOCAL_SIGN_IN });
    const main = s.host.defaultId();
    const custom = fill(s, main);
    const dump = servicesOf(s, main).backup.dump();
    change(s, main, custom);
    const broken = { ...dump, manifest: { ...dump.manifest, counts: { ...dump.manifest.counts, projects: 99 } } };
    expect(() => servicesOf(s, main).backup.restoreBoard(broken, { attachmentsFrom: null })).toThrow(/projects/);
    expect(have(s, main)).toEqual(changed);
  });
});

describe("the first start with one set of settings", TIMEOUT, () => {
  /** Two boards as a version before left them: each with settings of its own, and none in the server's database. */
  async function fromBefore(also: (s: BoardsServer, main: string) => Promise<unknown> = async () => {}) {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    await also(s, main);
    await s.stop();
    const store = openServerStore(join(s.config.homeDir, "server.sqlite"));
    store.write(() => {
      store.db.exec("DELETE FROM sail_custom; DELETE FROM sail_settings; DELETE FROM skills");
      for (const key of ["settingsShared", "sailSwitches", "providers"]) store.settings.delete(key);
    });
    store.close();
    const row = { lastOnMode: null, lastOnAt: null, config: {}, updatedAt: "2026-01-01T00:00:00.000Z" };
    const custom = (id: string, name: string) => ({
      id,
      name,
      ...SCRIPT,
      filters: { ...SCRIPT.filters, epicTasks: false },
      action: { ...SCRIPT.action, timeoutSeconds: 300, inputs: [] },
      armedAt: "2026-01-01T00:00:00.000Z",
      armedProjects: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const write = (path: string, days: number, name: string, projectId: string | null) => {
      const db = openDatabase(path);
      const repos = createRepos(db);
      transaction(db, () => {
        repos.settings.set("trashRetentionDays", days);
        repos.settings.set("sailPaused", name === "Side's");
        repos.settings.delete("sailFollowed");
        repos.sailCustom.insert(custom(name, name) as never);
        repos.sailSettings.upsert({
          ...row,
          scopeKind: "board",
          scopeId: null,
          automation: `custom:${name}`,
          mode: "on",
        });
        if (projectId)
          for (const key of [`custom:${name}`, "start_planned"])
            repos.sailSettings.upsert({
              ...row,
              scopeKind: "project",
              scopeId: projectId,
              automation: key,
              mode: "on",
            });
        repos.skills.put({
          name: name === "Side's" ? "side" : "main",
          body: "x",
          files: {},
          source: "user",
          automationId: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
      });
      db.close();
    };
    write(s.config.dbPath, 3, "Main's", null);
    write(join(s.config.homeDir, "boards", side, "data.sqlite"), 9, "Side's", at.id);
    return { config: s.config, main, side, at };
  }

  it("takes those of the first board for all of them, once", async () => {
    const { config, main, side, at } = await fromBefore();
    const s = await boardsServer(config);
    for (const id of [main, side]) {
      const { settings, customAutomations, sail, skills } = servicesOf(s, id);
      expect(settings.get().trashRetentionDays).toBe(3);
      expect(customAutomations.list().map((c) => c.name)).toEqual(["Main's"]);
      expect(sail.status().paused).toBe(false);
      expect(skills.list().flatMap((skill) => (skill.source === "user" ? [skill.name] : []))).toEqual(["main"]);
    }
    // Its projects' own switches stay, but for an automation nobody has now.
    expect(servicesOf(s, side).sail.modes()).toMatchObject([
      { scopeKind: "board", automation: "custom:Main's" },
      { scopeKind: "project", scopeId: at.id, automation: "start_planned", mode: "on" },
    ]);
    // The first board goes on where it was, and the other starts from now.
    expect(Object.keys(servicesOf(s, main).customAutomations.get("Main's").armedProjects)).toEqual(
      servicesOf(s, side)
        .projects.list()
        .map((p) => p.id),
    );
    servicesOf(s, side).settings.update({ trashRetentionDays: 30 });
    const again = await s.restart();
    expect(servicesOf(again, main).settings.get().trashRetentionDays).toBe(30);
  });

  it("starts every other board from now, a third one too", async () => {
    let third = "";
    let there = "";
    const { config, main, side, at } = await fromBefore(async (s) => {
      third = (await s.add("Third")).id;
      there = project(s, third, "Far").id;
    });
    const db = openDatabase(join(config.homeDir, "boards", third, "data.sqlite"));
    createRepos(db).settings.delete("sailFollowed");
    db.close();
    const s = await boardsServer(config);
    // The second, as it starts afresh, writes to the automation, which the third hears of before it has started itself.
    const { armedProjects } = servicesOf(s, main).customAutomations.get("Main's");
    expect(armedProjects[at.id]).toBeDefined();
    expect(armedProjects[there]).toBeDefined();
    expect(contextOf(s, side).services.sail.status().paused).toBe(false);
  });

  it("takes the first board's when it is archived too", async () => {
    const { config, main, side } = await fromBefore((s, first) => s.host.archive(first));
    const s = await boardsServer(config);
    for (const id of [main, side]) {
      expect(servicesOf(s, id).settings.get().trashRetentionDays).toBe(3);
      expect(servicesOf(s, id).sail.status().paused).toBe(false);
    }
  });

  it("takes the next board's when the first can't be read", async () => {
    const { config, side } = await fromBefore();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(config.dbPath, "this is no database, whatever it is named");
    const s = await boardsServer(config, { log: { warn: () => {}, error: () => {}, log: () => {} } as never });
    expect(servicesOf(s, side).settings.get().trashRetentionDays).toBe(9);
    expect(servicesOf(s, side).sail.status().paused).toBe(true);
  });
});
