import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BACKUPS_PATH,
  BOARDS_PATH,
  SAIL_START_PLANNED,
  type BackedUpBoard,
  type BackupDiff,
  type BackupHistory,
  type BringBackResult,
  type ListedBoard,
  type RestoreBoardResult,
  type RestoreTasksResult,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardConfig } from "../boards/folders.ts";
import { addTask, backupServer, contextOf, endBackups, git, pushTo, REPO } from "../test/backups.ts";
import { testEnv } from "../test/gitEnv.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";

// Bringing back what is in the repository, from every layout a released version wrote (docs/features/backup.md).

afterEach(endBackups);

type Server = Awaited<ReturnType<typeof backupServer>>;
const restoring = ({ s, post, view }: Server) => ({
  boards: () => s.json<BackedUpBoard[]>(`${BACKUPS_PATH}/boards`),
  history: async (folder: string) => (await s.json<BackupHistory>(`${BACKUPS_PATH}/history?folder=${folder}`)).commits,
  page: (folder: string, before = "") =>
    s.json<BackupHistory>(`${BACKUPS_PATH}/history?folder=${folder}${before && `&before=${before}`}`),
  diff: (folder: string, commit: string) =>
    s.json<BackupDiff>(`${BACKUPS_PATH}/diff?folder=${folder}&commit=${commit}`),
  tasks: (json: unknown) => post<RestoreTasksResult>("restore-tasks", json),
  board: (json: unknown) => post<RestoreBoardResult>("restore-board", json),
  /** As the window does, which says whether the starter board makes way. */
  bringBack: async (...folders: string[]) =>
    post<BringBackResult>("bring-back", { folders, replaceStarter: (await view()).starter }),
  refusal: async (path: string, json: unknown) => {
    const response = await s.request(`${BACKUPS_PATH}/${path}`, { method: "POST", json });
    return [response.status, ((await response.json()) as { error: { message: string } }).error.message];
  },
});
const titles = (b: Server, board: { id: string }) =>
  contextOf(b.s, board)
    .services.tasks.summaries({})
    .map((task) => task.title)
    .toSorted();

/** The images a board has, straight from its database. */
function imagesOf(b: Server, board: { id: string }) {
  const db = new DatabaseSync(boardConfig(b.s.config, b.s.host.store.boards.get(board.id)!).dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, filename, task_id AS taskId FROM task_attachments").all();
    return rows as Array<{ id: string; filename: string; taskId: string }>;
  } finally {
    db.close();
  }
}

/** What each released version said of the boards it backed up (fixtures/README.md). */
interface Released {
  projects: string[];
  tasks: Array<{
    number: number;
    title: string;
    status: string;
    description: string | null;
    labels: string[];
    steps: string[];
    links: string[];
    images: string[];
  }>;
}
const FIXTURES = join(import.meta.dirname, "fixtures");
/** The image the released versions were given. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const RELEASED = JSON.parse(readFileSync(join(FIXTURES, "released.json"), "utf8")) as Record<string, Released>;

/** A repository as a released version left it. */
function releasedRepository(b: Server, tag: string) {
  b.github.createRepository(REPO);
  const folder = b.github.folderOf(REPO);
  git(folder, "fetch", "--quiet", join(FIXTURES, "released.bundle"), `refs/tags/${tag}:refs/heads/main`);
}

/** A board as `Released` tells of one. */
function told(b: Server, board: { id: string }): Released {
  const { projects, tasks } = contextOf(b.s, board).services;
  const images = imagesOf(b, board);
  return {
    projects: projects
      .list()
      .map((p) => p.title)
      .toSorted(),
    tasks: tasks
      .summaries({})
      .map(({ id }) => tasks.detail(id))
      .map((t) => ({
        number: t.number,
        title: t.title,
        status: t.status,
        description: t.description,
        labels: t.labels,
        steps: t.phases.flatMap((p) => p.steps.map((step) => `${step.title}: ${step.status}`)),
        links: t.links.map((link) => link.url).toSorted(),
        images: images.filter((image) => image.taskId === t.id).map((image) => image.filename),
      }))
      .toSorted((a, z) => a.number - z.number),
  };
}

describe("backups a released version made", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it.each([
    ["flat", [["old-board", "flat", 5]]],
    ["one-folder", [["laptop", "one-folder", 6]]],
    [
      "folders",
      [
        ["desktop", "folders-desktop", 5],
        ["work-laptop", "folders", 6],
      ],
    ],
    [
      "last",
      [
        ["desktop", "folders-desktop", 5],
        ["work-laptop", "last", 6],
      ],
    ],
  ] as Array<[string, Array<[string, string, number]>]>)("brings back what is in %s", async (tag, folders) => {
    const b = await backupServer();
    const r = restoring(b);
    releasedRepository(b, tag);
    await b.connect();
    expect((await r.boards()).map((x) => [x.folder, x.tasks, x.boardId])).toEqual(
      folders.map(([folder, , tasks]) => [folder, tasks, null]),
    );

    const { boards } = await r.bringBack(...folders.map(([folder]) => folder));
    // The empty starter board made way.
    expect((await b.s.list()).map((x) => x.id)).toEqual(boards.map((x) => x.id));
    for (const [i, [, version]] of folders.entries()) {
      const { projects, tasks } = RELEASED[version]!;
      // Cortex has one project for a repository. The first versions didn't save which one a checkout is of.
      const merged = projects.filter((title) => version === "flat" || title !== "Alpha again");
      expect(told(b, boards[i]!)).toEqual({ projects: [...merged, "General"].toSorted(), tasks });
    }
    // The one image of each, with the bytes the released version was given.
    for (const board of boards) {
      const { attachments } = contextOf(b.s, board).services;
      const images = imagesOf(b, board).map(({ id }) => attachments.read(id).bytes.toString("base64"));
      expect(images).toEqual([PNG]);
    }
    // Each goes on in a folder of its own; the released app's stay as they were.
    const released = folders.map(([folder]) => git(b.github.folderOf(REPO), "rev-parse", `main:${folder}`));
    expect((await b.run()).status.lastError).toBeNull();
    expect(b.folders()).toHaveLength(folders.length * 2);
    expect(folders.map(([folder]) => git(b.github.folderOf(REPO), "rev-parse", `main:${folder}`))).toEqual(released);
    expect((await r.boards()).filter((x) => x.broughtBackAs).map((x) => x.folder)).toEqual(folders.map(([f]) => f));
  });

  it("follows a folder back through its names, to when the backup had none", async () => {
    const b = await backupServer();
    const r = restoring(b);
    releasedRepository(b, "last");
    await b.connect();
    const history = await r.history("work-laptop");
    expect(history.map((commit) => commit.subject)).toEqual([
      "Back up board: 6 tasks changed",
      "Back up board: settings and history",
      "Back up board: 5 tasks changed, 1 added",
      "Back up board: 1 task changed",
      "Back up board: 5 added",
    ]);

    // The board as the first backup had it, though the same folder was brought back as it is now.
    const [now] = (await r.bringBack("work-laptop")).boards;
    const { board, added } = await r.board({ folder: "work-laptop", commit: history.at(-1)!.commit });
    expect(added).toBe(true);
    expect(board.id).not.toBe(now!.id);
    expect(told(b, board).tasks).toEqual(RELEASED.flat!.tasks);
    // There is no board here to compare a released app's backup with.
    expect((await b.s.request(`${BACKUPS_PATH}/diff?folder=work-laptop&commit=HEAD`)).status).toBe(409);
  });

  it("offers none of the backups another board made under a name it had before", async () => {
    const b = await backupServer();
    const r = restoring(b);
    releasedRepository(b, "last");
    const old = git(b.github.folderOf(REPO), "log", "--format=%H", "main", "--", "laptop").split("\n");
    await b.connect();
    // The released app's folder was called this until it was renamed.
    const laptop = await b.s.add("Laptop");
    addTask(b.s, laptop, "Mine");
    await b.run();
    expect(b.folders()).toContain("laptop");
    expect((await r.history("laptop")).map((commit) => commit.subject)).toEqual(["Back up: 1 added"]);
    for (const commit of old) {
      expect((await r.refusal("restore-board", { folder: "laptop", commit }))[0]).toBe(404);
    }
    expect(titles(b, laptop)).toEqual(["Mine"]);
  });

  it("fits a released app's backup over the board it is of", async () => {
    const b = await backupServer();
    const r = restoring(b);
    releasedRepository(b, "last");
    const [main] = (await b.s.list()) as [ListedBoard];
    addTask(b.s, main, "Newer");
    // The old board's id lives on in the board that was made of it.
    pushTo(b.github, REPO, (work) => {
      const path = join(work, "work-laptop", "manifest.json");
      const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify({ ...manifest, instanceId: contextOf(b.s, main).instanceId }));
    });
    const old = git(b.github.folderOf(REPO), "rev-parse", "main");
    await b.connect();
    expect(await r.diff("work-laptop", old)).toMatchObject({ commit: old });
    const { added, safetyCopy } = await r.board({ folder: "work-laptop", commit: old });
    expect(added).toBe(false);
    expect(existsSync(safetyCopy!)).toBe(true);
    expect(told(b, main).tasks).toEqual(RELEASED.last!.tasks);
  });
});

const ACME = { id: "acme", name: "Acme", autoLink: false, importTools: [], importInstructions: "" };
const MINE = { ...ACME, id: "mine", name: "Mine" };

describe("restoring", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  /** Two boards, backed up, then changed. */
  async function changed() {
    const b = await backupServer();
    const r = restoring(b);
    b.github.createRepository(REPO);
    const [main] = (await b.s.list()) as [ListedBoard];
    const home = await b.s.add("Home");
    const milk = addTask(b.s, home, "Buy milk");
    const bread = addTask(b.s, home, "Buy bread");
    addTask(b.s, main, "Ship it");
    await b.connect();
    const { tasks } = contextOf(b.s, home).services;
    tasks.update(milk.id, { title: "Buy oat milk" }, "ui");
    tasks.delete([bread.id], {}, "ui");
    tasks.purge([bread.id], "ui");
    addTask(b.s, home, "Buy eggs");
    await b.run();
    const [, then] = await r.history("home");
    return { b, r, main, home, milk, bread, earlier: then!.commit };
  }

  it("lists the boards with their names, when and by what they were saved, and where they are now", async () => {
    const { b, r, main, home } = await changed();
    await b.s.json(`${BOARDS_PATH}/${home.id}/archive`, { method: "POST" });
    const [first, second] = await r.boards();
    expect(first).toMatchObject({ folder: "home", name: "Home", tasks: 2, boardId: home.id, archived: true });
    expect(second).toMatchObject({ folder: "main", boardId: main.id, archived: false, broughtBackAs: null });
    expect(Date.parse(first!.savedAt!)).toBeGreaterThan(0);
    expect(first!.savedBy).toBeTruthy();
  });

  it("puts back the tasks picked, on their board alone", async () => {
    const { b, r, main, home, milk, bread, earlier } = await changed();
    const diff = await r.diff("home", earlier);
    expect(diff.tasks.map((t) => `${t.title}: ${t.change}`).toSorted()).toEqual([
      "Buy bread: missing",
      "Buy milk: changed",
    ]);

    const askAgain = vi.spyOn(contextOf(b.s, home).integrations.linkRepair, "restored");
    await r.tasks({ folder: "home", commit: earlier, numbers: [99] });
    expect(askAgain).not.toHaveBeenCalled();
    const { results } = await r.tasks({ folder: "home", commit: earlier, numbers: [milk.number, bread.number, 99] });
    // Its machines are asked about the sessions the tasks came back with.
    expect(askAgain).toHaveBeenCalledOnce();
    expect(results.map((x) => x.ok)).toEqual([true, true, false]);
    expect(titles(b, home)).toEqual(["Buy bread", "Buy eggs", "Buy milk"]);
    expect(titles(b, main)).toEqual(["Ship it"]);
  });

  it("puts a whole board back as it was, keeps a copy of how it is, and leaves the others", async () => {
    const { b, r, main, home, earlier } = await changed();
    addTask(b.s, main, "Newer");
    const restored = await r.board({ folder: "home", commit: earlier });
    expect(restored).toMatchObject({ board: { id: home.id, name: "Home" }, added: false });
    expect(existsSync(restored.safetyCopy!)).toBe(true);
    expect(titles(b, home)).toEqual(["Buy bread", "Buy milk"]);
    expect(titles(b, main)).toEqual(["Newer", "Ship it"]);
    // The board is the same one, so it goes on in its folder.
    await b.run();
    expect(b.folders()).toEqual(["home", "main"]);
  });

  it("brings a deleted board back, from any day, and refuses what is here or archived", async () => {
    const { b, r, home, earlier } = await changed();
    expect(await r.refusal("bring-back", { folders: ["home"] })).toEqual([409, '"Home" is on Cortex already']);
    await b.s.json(`${BOARDS_PATH}/${home.id}/archive`, { method: "POST" });
    const archived = [409, expect.stringContaining('"Home" is archived')];
    expect(await r.refusal("restore-board", { folder: "home" })).toEqual(archived);
    expect(await r.refusal("restore-tasks", { folder: "home", numbers: [1] })).toEqual(archived);
    await b.s.request(`${BOARDS_PATH}/${home.id}`, { method: "DELETE", json: { name: "Home" } });

    // Saved while it was open, so that is how it comes back.
    expect((await r.boards())[0]).toMatchObject({ folder: "home", name: "Home", boardId: null, archived: false });
    expect((await r.refusal("restore-tasks", { folder: "home", numbers: [1] }))[0]).toBe(409);
    const [back] = (await r.bringBack("home")).boards;
    expect(titles(b, back!)).toEqual(["Buy eggs", "Buy oat milk"]);
    expect(await r.refusal("bring-back", { folders: ["home"] })).toEqual([409, '"Home" is on Cortex already']);
    const older = await r.board({ folder: "home", commit: earlier });
    expect(titles(b, older.board)).toEqual(["Buy bread", "Buy milk"]);
    expect((await r.refusal("bring-back", { folders: ["nope"] }))[0]).toBe(404);
    expect((await r.refusal("restore-board", { folder: "home", commit: "0000000" }))[0]).toBeGreaterThanOrEqual(400);
  });

  it("tells a deleted board's backups from those of a new board in its folder", async () => {
    const { b, r, home, earlier } = await changed();
    await b.s.json(`${BOARDS_PATH}/${home.id}/archive`, { method: "POST" });
    await b.s.request(`${BOARDS_PATH}/${home.id}`, { method: "DELETE", json: { name: "Home" } });
    pushTo(b.github, REPO, (work) => rmSync(join(work, "home"), { recursive: true }));
    await b.run();
    const next = await b.s.add("Home");
    addTask(b.s, next, "New here");
    await b.run();
    expect(b.folders()).toEqual(["home", "main"]);
    expect(await r.history("home")).toHaveLength(1);
    expect((await r.refusal("restore-board", { folder: "home", commit: earlier }))[0]).toBe(404);
    expect((await b.s.request(`${BACKUPS_PATH}/diff?folder=home&commit=${earlier}`)).status).toBe(404);
    expect(titles(b, next)).toEqual(["New here"]);
  });

  it("keeps the history of a board whose folder was deleted on GitHub and is written again", async () => {
    const { b, r, home, earlier } = await changed();
    const before = await r.history("home");
    pushTo(b.github, REPO, (work) => rmSync(join(work, "home"), { recursive: true }));
    expect((await b.run()).status.lastError).toBeNull();
    const after = await r.history("home");
    expect(after.slice(1)).toEqual(before);
    await r.board({ folder: "home", commit: earlier });
    expect(titles(b, home)).toEqual(["Buy bread", "Buy milk"]);
  });

  it("lets the empty board go at the next start, when a stop came as soon as the others were back", async () => {
    const { b, main } = await changed();
    const next = await backupServer({ github: b.github });
    await next.connect();
    // Connected, and nothing of this Cortex is in it.
    expect(await next.view()).toMatchObject({ boards: 0, waiting: 0 });
    const starter = next.s.host.defaultId();
    vi.spyOn(next.s.host.moving, "replaceStarter").mockRejectedValueOnce(new Error("stopped"));
    await restoring(next).bringBack("main", "home");
    expect(await next.view()).toMatchObject({ boards: 0, waiting: 3 });
    const restarted = await next.s.restart();
    await vi.waitFor(() => expect(restarted.host.store.boards.get(starter)).toBeNull());
    expect((await restarted.list()).map((x) => x.name)).toEqual([main.name, "Home"]);
  });

  it("brings every board onto an empty Cortex, the first one's settings with it, Sail paused", async () => {
    const { b, main } = await changed();
    contextOf(b.s, main).services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" });
    contextOf(b.s, main).services.settings.update({ ticketSystems: [ACME] });
    await b.run();

    const next = await backupServer({ github: b.github });
    await next.connect();
    const r = restoring(next);
    expect((await r.boards()).map((x) => [x.name, x.boardId])).toEqual([
      ["Home", null],
      [main.name, null],
    ]);
    const { boards } = await r.bringBack("main", "home");
    expect((await next.s.list()).map((x) => x.name)).toEqual([main.name, "Home"]);
    expect(titles(next, boards[0]!)).toEqual(["Ship it"]);
    expect(titles(next, boards[1]!)).toEqual(["Buy eggs", "Buy oat milk"]);
    for (const board of boards) expect(contextOf(next.s, board).services.sail.status().paused).toBe(true);
    // The settings every board shares come from the first of them.
    for (const { id } of boards) {
      expect(contextOf(next.s, { id }).services.settings.get().ticketSystems).toEqual([ACME]);
    }
    // Both go on, each Cortex in folders of its own.
    await next.run();
    await b.run();
    expect(b.folders()).toEqual(["home", "home-2", "main", "main-2"]);
  });

  it("keeps the empty board and what is set in Cortex, unless the owner was told they go", async () => {
    const { b, main } = await changed();
    contextOf(b.s, main).services.settings.update({ ticketSystems: [ACME] });
    await b.run();
    /** An empty Cortex its owner has set up already. */
    const setUp = async () => {
      const next = await backupServer({ github: b.github });
      contextOf(next.s, (await next.s.list())[0]!).services.settings.update({ ticketSystems: [MINE] });
      await next.connect();
      expect((await next.view()).starter).toBe(true);
      const systems = (board: { id: string }) => contextOf(next.s, board).services.settings.get().ticketSystems;
      return { next, systems };
    };
    for (const [path, what] of [
      ["bring-back", { folders: ["home"] }],
      ["restore-board", { folder: "home" }],
    ] as const) {
      const { next, systems } = await setUp();
      const starter = next.s.host.defaultId();
      await next.post(path, what);
      const boards = await next.s.list();
      expect(boards.map((x) => x.name)).toEqual(["Main", "Home"]);
      expect(boards[0]!.id).toBe(starter);
      expect(boards.map(systems)).toEqual([[MINE], [MINE]]);
      expect((await next.view()).starter).toBe(false);
    }
    const { next, systems } = await setUp();
    await next.post("restore-board", { folder: "home", replaceStarter: true });
    const boards = await next.s.list();
    expect(boards.map((x) => x.name)).toEqual(["Home"]);
    expect(boards.map(systems)).toEqual([[ACME]]);
  });

  it("restores nothing while the server moves away", async () => {
    const { b, r, home, milk, earlier } = await changed();
    const moves = b.s.host.serverMoves!;
    vi.spyOn(moves, "leaving").mockReturnValue(true);
    vi.spyOn(moves.sender, "goingTo").mockReturnValue({ address: "https://new", done: false, rollingBack: false });
    const source = { folder: "home", commit: earlier };
    expect(await r.refusal("restore-tasks", { ...source, numbers: [milk.number] })).toEqual([
      409,
      expect.stringContaining("Tasks can't be restored"),
    ]);
    expect((await r.refusal("restore-board", source))[0]).toBe(409);
    expect(titles(b, home)).toEqual(["Buy eggs", "Buy oat milk"]);
  });

  it("gives the backups a page at a time, back to the first and across a folder's names", async () => {
    const b = await backupServer();
    const r = restoring(b);
    releasedRepository(b, "last");
    const remote = b.github.folderOf(REPO);
    const tip = git(remote, "rev-parse", "main");
    // Enough of them on top of what the released app left for its own to be on the second page.
    const commits = Array.from({ length: 203 }, (_, i) =>
      [
        "commit refs/heads/main",
        `committer t <t@example.com> ${1_900_000_000 + i} +0000`,
        `data ${`Back up ${i}`.length}\nBack up ${i}`,
        ...(i === 0 ? [`from ${tip}`] : []),
        "M 100644 inline work-laptop/note.txt",
        `data ${String(i).length}\n${i}`,
        "",
      ].join("\n"),
    );
    execFileSync("git", ["fast-import", "--quiet"], { cwd: remote, input: commits.join("\n"), env: testEnv() });
    await b.connect();

    const first = await r.page("work-laptop");
    expect(first).toMatchObject({ more: true, commits: { length: 200 } });
    expect(first.commits[0]!.subject).toBe("Back up 202");
    // A backup in between moves nothing along.
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, "work-laptop", "note.txt"), "new"));
    await b.run();
    const second = await r.page("work-laptop", first.commits.at(-1)!.commit);
    expect(second.more).toBe(false);
    expect(second.commits.map((commit) => commit.subject)).toEqual([
      "Back up 2",
      "Back up 1",
      "Back up 0",
      "Back up board: 6 tasks changed",
      "Back up board: settings and history",
      "Back up board: 5 tasks changed, 1 added",
      "Back up board: 1 task changed",
      "Back up board: 5 added",
    ]);
    expect(await r.page("work-laptop", second.commits.at(-1)!.commit)).toEqual({ commits: [], more: false });
    const gone = `${BACKUPS_PATH}/history?folder=work-laptop&before=${"0".repeat(40)}`;
    expect((await b.s.request(gone)).status).toBe(404);

    const { board } = await r.board({ folder: "work-laptop", commit: second.commits.at(-1)!.commit });
    expect(told(b, board).tasks).toEqual(RELEASED.flat!.tasks);
  });

  it("brings back all of them or none", async () => {
    const { b } = await changed();
    pushTo(b.github, REPO, (work) => writeFileSync(join(work, "home", "projects.json"), "not json"));
    const next = await backupServer({ github: b.github });
    await next.connect();
    const before = await next.s.list();
    const response = await next.s.request(`${BACKUPS_PATH}/bring-back`, {
      method: "POST",
      json: { folders: ["main", "home"] },
    });
    expect(response.ok).toBe(false);
    expect(await next.s.list()).toEqual(before);
    expect((await restoring(next).boards()).map((x) => x.broughtBackAs)).toEqual([null, null]);
  });
});
