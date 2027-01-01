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
const TASKS: Record<string, FakeTask[]> = {
  first: [{ id: "t-1", number: "12", title: "Ours" }],
  side1234: [
    { id: "t-2", number: "12", title: "Theirs" },
    { id: "t-3", number: "13", title: "Only theirs" },
  ],
};
const first = store(null, TASKS.first!, [{ id: "p-1", workspaceRoot: shared }]);
const second = store("side1234", TASKS.side1234!, [{ id: "p-2", workspaceRoot: shared }]);
const both = [first, second];
const names = (n: { readonly [K in "tasks" | "paths" | "projectIds"]?: readonly string[] }) => ({
  tasks: [...(n.tasks ?? [])],
  paths: [...(n.paths ?? [])],
  projectIds: [...(n.projectIds ?? [])],
});

describe("an agent's call at a machine's one address", () => {
  it("goes to the one store of what it names, the task before the project before the folder, and is refused for two", async () => {
    const at = (boardId: string | null) => ({ to: "store", boardId });
    const refused = (...ids: string[]) => ({ to: "ambiguous", message: expect.stringMatching(ids.join(".*")) });
    // Stores of a Cortex (ADR 0042) have no tasks here, so each asks its board.
    const askingCortex = both.map((one) => ({
      ...one,
      services: store(one.boardId, [], one.services.projects.list()).services,
      findTask: (ref: string) => {
        const found = TASKS[one.boardId ?? "first"]!.find((t) => t.id === ref || `#${t.number}` === ref);
        return Promise.resolve(found ? { id: found.id, title: found.title, label: `#${found.number}` } : null);
      },
    }));
    for (const [stores, which] of [
      [both, "looked in"],
      [askingCortex, "asked"],
    ] as const) {
      for (const [named, to] of [
        [{ tasks: ["t-2"] }, at("side1234")],
        [{ tasks: ["#13"] }, at("side1234")],
        [{ tasks: ["t-1"] }, at(null)],
        [{ tasks: ["#12"] }, refused("t-1", "t-2")],
        [{ tasks: ["t-1", "t-3"] }, refused("tasks")],
        [{ paths: [`${shared}/src`] }, refused("folders")],
        [{ paths: [shared], tasks: ["t-2"] }, at("side1234")],
        [{ paths: [shared], projectIds: ["p-1"] }, at(null)],
        [{ paths: ["/data/runner/boards/side1234/worktrees/x"] }, at("side1234")],
        [{}, at(null)],
      ] as const) {
        const route = await routeAmongStores(names(named), stores);
        expect({ which, named, route }).toEqual({ which, named, route: to });
      }
    }
    // Once one board forgot its project there (it moved), the folder is the other's.
    const forgot = store("side1234", [], [{ id: "p-2", workspaceRoot: null }]);
    expect(await routeAmongStores(names({ paths: [`${shared}/src`] }), [first, forgot])).toEqual(at(null));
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
