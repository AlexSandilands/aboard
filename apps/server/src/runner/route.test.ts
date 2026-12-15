import { describe, expect, it } from "vitest";
import type { Services } from "../services/types.ts";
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
  it("goes to the store of the task it names, by id or by a number only one board has", () => {
    expect(routeAmongStores(names({ tasks: ["t-2"] }), both)).toEqual({ to: "store", boardId: "side1234" });
    expect(routeAmongStores(names({ tasks: ["#13"] }), both)).toEqual({ to: "store", boardId: "side1234" });
    expect(routeAmongStores(names({ tasks: ["t-1"] }), both)).toEqual({ to: "store", boardId: null });
  });

  it("is refused with both ids when a number names a task of each board", () => {
    const route = routeAmongStores(names({ tasks: ["#12"] }), both);
    expect(route.to).toBe("ambiguous");
    expect(route.to === "ambiguous" && route.message).toMatch(/t-1.*t-2/);
  });

  it("goes to the one board left with the folder once the other forgot the project there (a project moved)", () => {
    const forgot = store("side1234", [], [{ id: "p-2", workspaceRoot: null }]);
    expect(routeAmongStores(names({ paths: [`${shared}/src`] }), [first, forgot])).toEqual({
      to: "store",
      boardId: null,
    });
  });

  it("is refused when a folder two boards use is all it names, and not once it names the task too", () => {
    expect(routeAmongStores(names({ paths: [`${shared}/src`] }), both).to).toBe("ambiguous");
    expect(routeAmongStores(names({ paths: [shared], tasks: ["t-2"] }), both)).toEqual({
      to: "store",
      boardId: "side1234",
    });
  });

  it("goes by the store's own folders and projects, and to the first store when it names nothing", () => {
    expect(routeAmongStores(names({ paths: ["/data/runner/boards/side1234/worktrees/x"] }), both)).toEqual({
      to: "store",
      boardId: "side1234",
    });
    expect(routeAmongStores(names({ projectIds: ["p-1"] }), both)).toEqual({ to: "store", boardId: null });
    expect(routeAmongStores(names({}), both)).toEqual({ to: "store", boardId: null });
    expect(routeAmongStores(names({ tasks: ["t-1", "t-3"] }), both).to).toBe("ambiguous");
  });
});
