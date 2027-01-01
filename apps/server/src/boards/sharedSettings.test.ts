import { customAutomationKey, machineListValue, type AppSettings, type BoardEvent } from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app.ts";
import { openDatabase, transaction, type Db } from "../db/database.ts";
import { createRepos } from "../db/repos/index.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { asRequester } from "../services/requester.ts";
import { asOwner } from "../test/signIn.ts";
import { LOCAL_SIGN_IN, serverConfig } from "../test/serverConfig.ts";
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
  it("are every board's from a change on one, an archived one too, with its own in one go or not at all, and after a restart", async () => {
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

    const view = { id: "a", name: "Mine", filters: {} };
    there.length = 0;
    // The views, written after it, are refused for sharing a name.
    expect(() =>
      servicesOf(s, side).settings.update({ trashRetentionDays: 3, savedViews: [view, { ...view, id: "b" }] }),
    ).toThrow(/already exists/);
    expect(servicesOf(s, side).settings.get()).toMatchObject({ trashRetentionDays: 30, savedViews: [] });
    expect(there).toEqual([]);
    servicesOf(s, side).settings.update({ trashRetentionDays: 3, savedViews: [view], unlistedProjects: ["p"] });
    const again = await s.restart();
    const ofAll = { autoReview: true, trashRetentionDays: 3 };
    expect(servicesOf(again, main).settings.get()).toMatchObject({ ...ofAll, savedViews: [], unlistedProjects: [] });
    expect(servicesOf(again, side).settings.get()).toMatchObject({
      ...ofAll,
      savedViews: [{ name: "Mine" }],
      unlistedProjects: ["p"],
    });
  });
});

describe("Sail on a server with several boards", TIMEOUT, () => {
  it("starts an automation afresh on every board as it is switched on, unpaused or its board restored, but where a project has it off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { s, main, side } = await twoBoards();
      const shelved = (await s.add("Shelved")).id;
      const [tool, old] = [project(s, side, "Tool"), project(s, shelved, "Old")];
      const home = servicesOf(s, main).projects.findGeneral()!;
      await s.host.archive(shelved);
      const { id } = automation(s, main, "Notes");
      const key = customAutomationKey(id);
      const startedIn = (at: { id: string }) => servicesOf(s, side).customAutomations.get(id).armedProjects[at.id];
      /** The project's own start, or the automation's. */
      const armed = (at: { id: string }) => startedIn(at) ?? servicesOf(s, side).customAutomations.get(id).armedAt;
      /** What a change started afresh, a second after whatever was before it. */
      const restarted = (change: () => void) => {
        const before = [home, tool].map(armed);
        vi.setSystemTime(Date.now() + 1000);
        change();
        return [home, tool].map((at, i) => armed(at) > before[i]!);
      };
      // A new one is in Preview everywhere, which starts it on the other board as well, and not on an archived one.
      expect([tool, old].map((at) => startedIn(at) !== undefined)).toEqual([true, false]);
      const heard = heardOn(contextOf(s, side));
      const { sail } = servicesOf(s, main);
      expect(restarted(() => sail.setScope("board", null, key, { mode: "on" }))).toEqual([true, true]);
      expect(servicesOf(s, side).sail.modes()).toMatchObject([{ scopeKind: "board", automation: key, mode: "on" }]);
      expect(heard).toContain("sail.changed");
      // An edit of its settings alone holds nothing back.
      expect(restarted(() => sail.setScope("board", null, key, { config: {} }))).toEqual([false, false]);

      expect(restarted(() => sail.setPaused(true))).toEqual([false, false]);
      expect(servicesOf(s, side).sail.status().paused).toBe(true);
      expect(restarted(() => servicesOf(s, side).sail.setPaused(false))).toEqual([true, true]);
      expect(sail.status().paused).toBe(false);
      await s.host.restore(shelved);
      expect(startedIn(old)).toBe(new Date().toISOString());

      // A project's own switch is that board's alone, and goes over the one for every board.
      servicesOf(s, side).sail.setScope("project", tool.id, key, { mode: "off" });
      sail.setScope("board", null, key, { mode: "on" });
      const onIn = (at: { id: string }) =>
        servicesOf(s, side)
          .sail.scope("project", at.id)
          .find((e) => e.automation === key)!.enabled;
      expect([tool, servicesOf(s, side).projects.findGeneral()!].map(onIn)).toEqual([false, true]);
      expect(sail.modes()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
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

  // Only one of them names it each time: the write to the server's table is skipped when nothing does.
  it.each(["a list", "a change that waits for a yes"])(
    "names a replaced machine's new install in %s",
    async (where) => {
      const { s, main, side } = await twoBoards();
      const [home, other] = [contextOf(s, main), contextOf(s, side)];
      const add = (name: string) =>
        home.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
      const [old, fresh, laptop] = [add("engine"), add("engine 2"), add("laptop")];
      const nightly = {
        name: "Nightly",
        ...SCRIPT,
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
      };
      const { id } = asOwner(() => other.services.customAutomations.create(nightly as never));
      const listed = machineListValue("except", [fresh.id, laptop.id]);
      if (where === "a list") asOwner(() => other.services.customAutomations.setMachine(id, listed));
      else {
        const request = { automation: { ...nightly, name: "Nightly 2" } as never, note: "", replaces: id };
        other.services.automationRequests.propose(request, { machineId: listed });
      }
      const named = (on: AppContext) => {
        const custom = on.services.customAutomations.get(id);
        return where === "a list" ? custom.machineId : custom.proposal?.machineId;
      };
      expect(named(home)).toBe(listed);
      home.services.disconnects.disconnected(old.id);
      home.integrations.fleet.replace(old.id, { id: fresh.id, instanceId: fresh.instanceId }, "user");
      for (const on of [home, other]) expect(named(on)).toBe(machineListValue("except", [old.id, laptop.id]));
    },
  );
});

describe("what an agent asks for on an automation, on a server with several boards", TIMEOUT, () => {
  const by = { kind: "client", id: null, name: "claude-code" } as const;
  const draft = (over: object = {}) => ({ automation: { name: "Notes", ...SCRIPT, ...over } }) as never;
  const unread = (s: BoardsServer, id: string) => servicesOf(s, id).notifications.list().unread;

  it("is said yes to where its projects are, or on any board when it is for every project", async () => {
    const { s, main, side } = await twoBoards();
    const at = project(s, side, "Tool");
    const propose = (...args: Parameters<ReturnType<typeof servicesOf>["automationRequests"]["propose"]>) =>
      asRequester(by, () => servicesOf(s, side).automationRequests.propose(...args));
    const { automationId, projects } = propose(draft(), { projectIds: [at.id] });
    expect(projects.map((p) => p.title)).toEqual(["Tool"]);
    const there = servicesOf(s, main).automationRequests.get(automationId)!;
    expect(there.refusal).toBe('It is for projects of the board "Side": say yes to it there');
    expect(() => asOwner(() => servicesOf(s, main).automationRequests.approve(automationId, there.version))).toThrow(
      /say yes to it there/,
    );
    const here = servicesOf(s, side).automationRequests.get(automationId)!;
    asOwner(() => servicesOf(s, side).automationRequests.approve(automationId, here.version));
    const scoped = { scopeKind: "project", scopeId: at.id, automation: customAutomationKey(automationId), mode: "on" };
    expect(servicesOf(s, side).sail.modes()).toMatchObject([scoped]);
    // On there, so nothing waits here either.
    expect(servicesOf(s, main).automationRequests.get(automationId)).toBeNull();

    const all = propose(draft({ name: "For all" })).automationId;
    expect(unread(s, side)).toBe(1);
    const request = servicesOf(s, main).automationRequests.get(all)!;
    expect(request).toMatchObject({ everywhere: true, boards: ["Side"], refusal: null });
    asOwner(() => servicesOf(s, main).automationRequests.approve(all, request.version));
    // Marked read where it was asked.
    expect(unread(s, side)).toBe(0);
    const everywhere = { scopeKind: "board", automation: customAutomationKey(all), mode: "on" };
    expect(servicesOf(s, side).sail.modes()).toMatchObject([everywhere, scoped]);
  });

  describe("goes on by a yes where it is in Preview, and never back on once it is switched off", TIMEOUT, () => {
    const OFF = "It is off: switch it on in Settings → Automations, where its projects are picked";
    const nowhere = { kind: "switch_on", everywhere: false, projects: [], boards: [], refusal: OFF };
    /** Automations the user makes, each for a project of Side alone: in Preview there, as a new one starts. */
    const makes = async () => {
      const { s, main, side } = await twoBoards();
      const inProject = (title: string) => {
        const at = project(s, side, title);
        const { id } = servicesOf(s, side).customAutomations.create({
          ...SCRIPT,
          name: title,
          projectIds: [at.id],
        } as never);
        const key = customAutomationKey(id);
        const request = (board: string) => servicesOf(s, board).automationRequests.get(id);
        const approve = (board: string) => {
          const { version } = request(board)!;
          return asOwner(() => servicesOf(s, board).automationRequests.approve(id, version));
        };
        return {
          at,
          id,
          key,
          request,
          approve,
          set: (board: string, projectId: string | null, mode: "on" | "preview" | "off" | "inherit") =>
            servicesOf(s, board).sail.setScope(projectId ? "project" : "board", projectId, key, { mode }),
          epic: (mode: "on" | "preview" | "off", epicId: string) =>
            servicesOf(s, side).sail.setScope("epic", epicId, key, { mode }, at.id),
          /** No board offers to switch it on, and none does when told to. */
          expectOff: (why: string) => {
            for (const board of [main, side]) {
              expect({ why, ...request(board) }).toMatchObject({ why, ...nowhere });
              expect(() => approve(board)).toThrow(OFF);
            }
            const on = servicesOf(s, side).sail.modes();
            expect([why, on.filter((m) => m.automation === key && m.mode === "on")]).toEqual([why, []]);
          },
        };
      };
      const epicIn = (at: { id: string }) =>
        servicesOf(s, side).tasks.create({ projectId: at.id, title: "Checkout", kind: "epic" });
      return { s, main, side, inProject, epicIn };
    };

    it("not where every project, one project or one epic had it, or in a project that is gone", async () => {
      const { main, side, s, inProject, epicIn } = await makes();
      const all = inProject("All");
      all.set(side, all.at.id, "inherit");
      all.set(main, null, "on");
      all.set(main, null, "off");
      all.expectOff("every project had it");

      const epics = inProject("Epics");
      const epic = epicIn(epics.at);
      epics.set(side, epics.at.id, "off");
      epics.epic("on", epic.id);
      expect(epics.request(side)).toBeNull();
      epics.epic("off", epic.id);
      epics.expectOff("the epic had it");

      const one = inProject("One");
      const { projects } = servicesOf(s, side);
      const asked = () => [one.request(main), one.request(side)];
      one.set(side, one.at.id, "on");
      expect(asked()).toEqual([null, null]);
      one.set(side, one.at.id, "off");
      one.expectOff("the project had it");
      // Left on, it counts for as long as its project is open.
      one.set(side, one.at.id, "on");
      projects.update(one.at.id, { archived: true });
      expect(asked()).toMatchObject([nowhere, nowhere]);
      projects.update(one.at.id, { archived: false });
      expect(asked()).toEqual([null, null]);
      projects.delete(one.at.id);
      expect(asked()).toMatchObject([nowhere, nowhere]);
    });

    it("not on a server its board was brought to", async () => {
      const { s, main, side, inProject } = await makes();
      const { at, id, set } = inProject("Tool");
      set(side, at.id, "on");
      set(side, at.id, "off");
      const dump = servicesOf(s, main).backup.dump();
      const other = await boardsServer({ role: "cortex", signIn: LOCAL_SIGN_IN });
      const services = servicesOf(other, other.host.defaultId());
      services.backup.restoreBoard(dump, { attachmentsFrom: null });
      expect(services.automationRequests.get(id)).toMatchObject(nowhere);
    });

    it("in the epic, on the board or everywhere that it is in Preview, and nowhere by a change to one that is off", async () => {
      const { s, main, side, inProject, epicIn } = await makes();
      const epics = inProject("Epics");
      const epic = epicIn(epics.at);
      epics.set(side, epics.at.id, "off");
      epics.epic("preview", epic.id);
      expect(epics.request(side)).toMatchObject({
        projects: [{ title: "Epics", epics: ["Checkout"] }],
        refusal: null,
      });
      epics.approve(side);
      expect(epics.request(side)).toBeNull();
      const on = servicesOf(s, side)
        .sail.modes()
        .filter((m) => m.automation === epics.key && m.mode === "on");
      expect(on).toMatchObject([{ scopeKind: "epic", scopeId: epic.id }]);

      // For each board's own projects.
      const tool = inProject("Tool");
      const site = project(s, main, "Site");
      const there = 'It is for projects of the board "Side": say yes to it there';
      expect(tool.request(main)).toMatchObject({ everywhere: false, projects: [], refusal: there });
      tool.set(main, site.id, "preview");
      expect(tool.request(side)).toMatchObject({ everywhere: false, projects: [{ title: "Tool" }], refusal: null });
      expect(tool.request(main)).toMatchObject({ everywhere: false, projects: [{ title: "Site" }], refusal: null });
      tool.approve(main);
      expect(tool.request(main)).toBeNull();
      // Side's own is still in Preview, and a yes there is still to give.
      expect(tool.request(side)).toMatchObject({ projects: [{ title: "Tool" }], refusal: null });
      servicesOf(s, side).projects.update(tool.at.id, { archived: true });
      tool.set(main, site.id, "off");
      tool.expectOff("its project is archived");

      // Everywhere, with one project in Preview by itself.
      const all = inProject("All");
      all.set(main, null, "preview");
      const asked = () => [all.request(main), all.request(side)];
      expect(asked()).toMatchObject([
        { everywhere: true, refusal: null },
        { everywhere: true, refusal: null },
      ]);
      all.approve(side);
      expect(asked()).toEqual([null, null]);

      const changed = inProject("Changed");
      changed.set(side, changed.at.id, "off");
      asRequester(by, () =>
        servicesOf(s, main).automationRequests.propose({
          ...(draft({ name: "Changed", action: { kind: "shell", command: "false" } }) as object),
          replaces: changed.id,
        } as never),
      );
      expect(changed.request(main)).toMatchObject({ kind: "change", live: false, refusal: null });
      expect(changed.approve(main).action).toMatchObject({ command: "false" });
      changed.expectOff("it was off when it was changed");
    });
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
    const row = { lastOnMode: null, config: {}, updatedAt: "2026-01-01T00:00:00.000Z" };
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

  /** A copy of what `fromBefore` left, to start from again. */
  const copyOf = (config: BoardsServer["config"]) => {
    const copy = serverConfig({ role: "cortex", signIn: LOCAL_SIGN_IN });
    cpSync(config.homeDir, copy.homeDir, { recursive: true });
    return copy;
  };

  it("takes those of the first board for all of them, once, each other board starting from now", async () => {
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
    for (const id of [main, side, third]) {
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
    // The first board goes on where it was, and the others start from now. The second, as it does, writes to the
    // automation, which the third hears of before it has started itself.
    const { armedProjects } = servicesOf(s, main).customAutomations.get("Main's");
    const others = [side, third].flatMap((id) => servicesOf(s, id).projects.list());
    expect(Object.keys(armedProjects).toSorted()).toEqual(others.map((p) => p.id).toSorted());
    expect(Object.keys(armedProjects)).toEqual(expect.arrayContaining([at.id, there]));
    servicesOf(s, side).settings.update({ trashRetentionDays: 30 });
    const again = await s.restart();
    expect(servicesOf(again, main).settings.get().trashRetentionDays).toBe(30);
  });

  it("takes the first board's when it is archived too, and the next one's when it can't be read", async () => {
    const { config, main, side } = await fromBefore();
    const shelved = copyOf(config);
    const store = openServerStore(join(shelved.homeDir, "server.sqlite"));
    store.write(() => store.boards.setArchived(main, "2026-01-01T00:00:00.000Z"));
    store.close();
    const archived = await boardsServer(shelved);
    expect((await archived.list()).map((board) => board.state)).toEqual(["archived", "open"]);
    for (const id of [main, side]) {
      expect(servicesOf(archived, id).settings.get().trashRetentionDays).toBe(3);
      expect(servicesOf(archived, id).sail.status().paused).toBe(false);
    }

    writeFileSync(config.dbPath, "this is no database, whatever it is named");
    const s = await boardsServer(config, { log: { warn: () => {}, error: () => {}, log: () => {} } as never });
    expect(servicesOf(s, side).settings.get().trashRetentionDays).toBe(9);
    expect(servicesOf(s, side).sail.status().paused).toBe(true);
  });
});
