import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { callNames } from "../../http/toolCall.ts";
import type { Services } from "../../services/types.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { createFolderLooks } from "./folderLooks.ts";
import { createTurns } from "./folderReads.ts";
import { routeAmongStores, type RoutedStore } from "./route.ts";

// Which store of a machine an agent's call at its one address is for (ADR 0038).

interface FakeTask {
  id: string;
  number: string;
  title: string;
}

const store = (
  boardId: string | null,
  tasks: FakeTask[],
  projects: Array<{ id: string; workspaceRoot: string | null }>,
): RoutedStore => {
  const find = (ref: string) => tasks.find((t) => t.id === ref || `#${t.number}` === ref || t.number === ref);
  const services = {
    tasks: {
      resolveId(ref: string) {
        const found = find(ref);
        if (!found) throw new Error("not found");
        return found.id;
      },
      summary: (id: string) => ({ ...tasks.find((t) => t.id === id)!, number: 0, numberLabel: null }),
    },
    projects: { list: () => projects },
    workingCopies: { boardProjects: () => [] },
  } as unknown as Services;
  const folder = boardId ? `/data/runner/boards/${boardId}` : "/data/runner";
  return { boardId, services, config: { dbPath: `${folder}/data.sqlite`, worktreesDir: `${folder}/worktrees` } };
};

const shared = "/home/me/code/app";
const first = store(null, [{ id: "t-1", number: "12", title: "Ours" }], [{ id: "p-1", workspaceRoot: shared }]);
const second = store(
  "side1234",
  [
    { id: "t-2", number: "12", title: "Theirs" },
    { id: "t-3", number: "13", title: "Only theirs" },
  ],
  [{ id: "p-2", workspaceRoot: shared }],
);
const both = [first, second];
const names = (n: Partial<{ tasks: string[]; paths: string[]; projectIds: string[] }>) => ({
  tasks: n.tasks ?? [],
  paths: n.paths ?? [],
  projectIds: n.projectIds ?? [],
});

describe("an agent's call at a machine's one address", () => {
  it("goes to the store of the task it names, by id or by a number only one board has", async () => {
    expect(await routeAmongStores(names({ tasks: ["t-2"] }), both)).toEqual({ to: "store", boardId: "side1234" });
    expect(await routeAmongStores(names({ tasks: ["#13"] }), both)).toEqual({ to: "store", boardId: "side1234" });
    expect(await routeAmongStores(names({ tasks: ["t-1"] }), both)).toEqual({ to: "store", boardId: null });
  });

  it("is refused with both ids when a number names a task of each board", async () => {
    const route = await routeAmongStores(names({ tasks: ["#12"] }), both);
    expect(route.to).toBe("ambiguous");
    expect(route.to === "ambiguous" && route.message).toMatch(/t-1.*t-2/);
  });

  it("goes to the one board left with the folder once the other forgot the project there (a project moved)", async () => {
    const forgot = store("side1234", [], [{ id: "p-2", workspaceRoot: null }]);
    expect(await routeAmongStores(names({ paths: [`${shared}/src`] }), [first, forgot])).toEqual({
      to: "store",
      boardId: null,
    });
  });

  it("is refused when a folder two boards use is all it names, and not once it names the task too", async () => {
    expect((await routeAmongStores(names({ paths: [`${shared}/src`] }), both)).to).toBe("ambiguous");
    expect(await routeAmongStores(names({ paths: [shared], tasks: ["t-2"] }), both)).toEqual({
      to: "store",
      boardId: "side1234",
    });
  });

  it("goes by the store's own folders and projects, and to the first store when it names nothing", async () => {
    expect(await routeAmongStores(names({ paths: ["/data/runner/boards/side1234/worktrees/x"] }), both)).toEqual({
      to: "store",
      boardId: "side1234",
    });
    expect(await routeAmongStores(names({ projectIds: ["p-1"] }), both)).toEqual({ to: "store", boardId: null });
    expect(await routeAmongStores(names({}), both)).toEqual({ to: "store", boardId: null });
    expect((await routeAmongStores(names({ tasks: ["t-1", "t-3"] }), both)).to).toBe("ambiguous");
  });

  it("asks Cortex which task a number names for a store that keeps no copies, and is refused when two boards have it", async () => {
    // Stores of a Cortex (ADR 0042): no task here, so each asks its board.
    const onCortex = (boardId: string | null, found: Record<string, { id: string; title: string }>): RoutedStore => ({
      ...store(boardId, [], []),
      findTask: (ref) => Promise.resolve(found[ref] ? { ...found[ref], label: ref } : null),
    });
    const ours = onCortex(null, { "#12": { id: "c-1", title: "Ours" } });
    const theirs = onCortex("side1234", { "#12": { id: "c-2", title: "Theirs" }, "#13": { id: "c-3", title: "Only" } });
    expect(await routeAmongStores(names({ tasks: ["#13"] }), [ours, theirs])).toEqual({
      to: "store",
      boardId: "side1234",
    });
    const route = await routeAmongStores(names({ tasks: ["#12"] }), [ours, theirs]);
    expect(route.to === "ambiguous" && route.message).toMatch(/c-1.*c-2/);
  });

  it("counts every task a call names, whatever it is to it, and refuses a number both boards have", async () => {
    for (const name of ["blockedBy", "byTask", "beforeTask", "afterTask", "addBlockedBy", "removeBlockedBy"]) {
      const value = name === "blockedBy" || name.endsWith("BlockedBy") ? ["#12"] : "#12";
      const route = await routeAmongStores(callNames({ title: "Next", general: true, [name]: value }), both);
      expect({ name, to: route.to }).toEqual({ name, to: "ambiguous" });
    }
  });

  it("is refused while a board can't say whether it has the task, never sent to the other", async () => {
    const answering: RoutedStore = {
      ...store(null, [], []),
      findTask: (ref) => Promise.resolve(ref === "#12" ? { id: "c-1", title: "Ours", label: ref } : null),
    };
    const silent: RoutedStore = {
      ...store("side1234", [], []),
      findTask: () => Promise.reject(new Error("Cortex can't be reached")),
    };
    const route = await routeAmongStores(names({ tasks: ["#12"] }), [answering, silent]);
    expect(route.to).toBe("ambiguous");
    expect(route.to === "ambiguous" && route.message).toMatch(/Cortex can't be reached/);
    // An id is one task wherever it is: the board that has it is enough.
    const byId: RoutedStore = {
      ...answering,
      findTask: (ref) => Promise.resolve(ref === "c-1" ? { id: "c-1", title: "Ours", label: "#12" } : null),
    };
    expect(await routeAmongStores(names({ tasks: ["c-1"] }), [byId, silent])).toEqual({ to: "store", boardId: null });
  });

  it("still finds the store of a folder while a project's drive doesn't answer", async () => {
    const looks = createFolderLooks({ files: silentFolders("/mnt/nas").files, turn: createTurns() });
    const nas = store(null, [], [{ id: "p-1", workspaceRoot: "/mnt/nas/app" }]);
    // Not in /home, which is a link on a Mac: only one of the two is looked up before the drive takes all the time.
    const local = store("side1234", [], [{ id: "p-2", workspaceRoot: "/srv/code/other" }]);
    const to = (path: string) => routeAmongStores(names({ paths: [path] }), [nas, local], looks);
    expect(await to("/srv/code/other/src")).toEqual({ to: "store", boardId: "side1234" });
    // Known by its path as written while it never answered.
    expect(await to("/mnt/nas/app/src")).toEqual({ to: "store", boardId: null });
  });

  it.skipIf(process.platform === "win32")("doesn't read a named folder itself on a drive that is silent", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.id}-route-`)));
    try {
      mkdirSync(join(home, "app"));
      mkdirSync(join(home, "other"));
      // Read synchronously, the link would lead into the second store's project whatever the drive does.
      symlinkSync(join(home, "app"), join(home, "nas"));
      const drive = silentFolders(join(home, "nas"));
      const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
      const stores = [
        store(null, [], [{ id: "p-1", workspaceRoot: join(home, "other") }]),
        store("side1234", [], [{ id: "p-2", workspaceRoot: join(home, "app") }]),
      ];
      const to = () => routeAmongStores(names({ paths: [join(home, "nas")] }), stores, looks);
      expect(await to()).toEqual({ to: "store", boardId: null });
      await drive.release();
      expect(await to()).toEqual({ to: "store", boardId: "side1234" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("nor through a link in one of its own worktrees", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.id}-route-`)));
    try {
      const worktree = join(home, "side", "worktrees", "app", "1-edit");
      mkdirSync(worktree, { recursive: true });
      mkdirSync(join(home, "app"));
      // Read synchronously, the link would lead into the first store's project whatever the drive does.
      symlinkSync(join(home, "app"), join(worktree, "nas"));
      const drive = silentFolders(join(worktree, "nas"));
      const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
      const stores = [
        store(null, [], [{ id: "p-1", workspaceRoot: join(home, "app") }]),
        {
          ...store("side1234", [], []),
          config: { dbPath: join(home, "side", "data.sqlite"), worktreesDir: join(home, "side", "worktrees") },
        },
      ];
      const to = () => routeAmongStores(names({ paths: [join(worktree, "nas")] }), stores, looks);
      // As written, in the second store's worktree.
      expect(await to()).toEqual({ to: "store", boardId: "side1234" });
      await drive.release();
      expect(await to()).toEqual({ to: "store", boardId: null });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
