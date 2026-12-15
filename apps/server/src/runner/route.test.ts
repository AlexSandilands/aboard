import { describe, expect, it } from "vitest";
import type { Services } from "../services/types.ts";
import { routeAmongStores, type RoutedStore } from "./route.ts";

// Which store of a machine an agent's call at its one address is for (ADR 0038).

interface FakeTask {
  id: string;
  number: string;
  title: string;
  /** A copy the board handed this machine (ADR 0016). */
  held?: boolean;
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
    workingCopies: {
      boardProjects: () => [],
      role: (id: string) => (tasks.find((t) => t.id === id)?.held ? "held" : null),
    },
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

  it("finds a task the machine holds in its own copy, without asking Cortex, so it routes while Cortex is away", async () => {
    const away = (boardId: string | null, tasks: FakeTask[]): RoutedStore => ({
      ...store(boardId, tasks, []),
      findTask: () => Promise.reject(new Error("Cortex is unreachable")),
    });
    const ours = away(null, []);
    const theirs = away("side1234", [{ id: "h-1", number: "E7", title: "Held", held: true }]);
    expect(await routeAmongStores(names({ tasks: ["#E7"] }), [ours, theirs])).toEqual({
      to: "store",
      boardId: "side1234",
    });
  });
});
