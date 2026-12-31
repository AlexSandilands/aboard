import {
  type ListedBoard,
  type ProjectMovePreview,
  type ProjectMoveResult,
  foldersLeft,
  projectMoveNotes,
  projectMovedLine,
  projectMovesLine,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { moveTargets } from "~/components/boards/movePreview.logic";
import { canMoveProject, firstTarget, moveTo, previewBoard, requiredInto, shownRefusals } from "./moveProject.logic";

const board = (id: string, more: Partial<ListedBoard> = {}): ListedBoard =>
  ({
    id,
    name: id,
    color: 200,
    state: "open",
    error: null,
    isDefault: false,
    path: `/b/${id}/`,
    archivedAt: null,
    taskCount: 0,
    ...more,
  }) as ListedBoard;

const preview = (more: Partial<ProjectMovePreview> = {}): ProjectMovePreview => ({
  project: { id: "p1", title: "shop" },
  from: { id: "main", name: "Main" },
  to: { id: "personal", name: "Personal" },
  refusals: [],
  counts: {
    tasks: 3,
    epics: 0,
    archived: 0,
    deleted: 0,
    images: 0,
    recurring: 0,
  },
  missingImages: 0,
  lostLinks: [],
  sailFlagsOff: [],
  renumbered: [],
  existing: null,
  copied: { labels: [] },
  switchedOff: { recurring: 0, switches: 0 },
  takenBack: [],
  ...more,
});

describe("where a project can go", () => {
  const list = {
    current: "main",
    boards: [
      board("main"),
      board("personal"),
      board("old", { state: "archived" }),
      board("broken", { state: "failed", error: "can't open" }),
    ],
  };

  it("offers the server's other open boards, then a new one", () => {
    expect(moveTargets(list).map((b) => b.id)).toEqual(["personal"]);
    expect(firstTarget(list)).toEqual({ kind: "board", id: "personal" });
    expect(firstTarget({ current: "main", boards: [board("main")] })).toEqual({
      kind: "new",
    });
  });

  it("offers first the board a move was asked for with, when the project can go there", () => {
    const two = { ...list, boards: [...list.boards, board("work")] };
    expect(firstTarget(two, "work")).toEqual({ kind: "board", id: "work" });
    expect(firstTarget(two, "old")).toEqual({ kind: "board", id: "personal" });
    expect(firstTarget(two, "main")).toEqual({ kind: "board", id: "personal" });
  });

  it("is for whoever manages boards, and never for General", () => {
    expect(canMoveProject({ canManage: true }, false)).toBe(true);
    expect(canMoveProject({ canManage: true }, true)).toBe(false);
    expect(canMoveProject({ canManage: false }, false)).toBe(false);
    expect(canMoveProject(undefined, false)).toBe(false);
  });

  it("asks the server about a board, or a new one by null", () => {
    expect(previewBoard({ kind: "board", id: "personal" })).toBe("personal");
    expect(previewBoard({ kind: "new" })).toBeNull();
    expect(moveTo({ kind: "new" }, { name: "  Work ", color: 40 })).toEqual({
      newBoard: { name: "Work", color: 40 },
    });
    expect(moveTo({ kind: "board", id: "personal" }, { name: "", color: 40 })).toEqual({ board: "personal" });
  });
});

describe("the preview", () => {
  it("says what moves, with only what there is", () => {
    expect(projectMovesLine(preview())).toBe("3 tasks");
    expect(
      projectMovesLine(
        preview({
          counts: {
            tasks: 7,
            epics: 2,
            archived: 2,
            deleted: 1,
            images: 4,
            recurring: 1,
          },
        }),
      ),
    ).toBe("5 tasks and 2 epics (2 archived and 1 in the trash), 4 images and 1 recurring task");
    expect(projectMovesLine(preview({ counts: { ...preview().counts, tasks: 2, epics: 1 } }))).toBe(
      "1 task and 1 epic",
    );
  });

  it("asks about a project there instead of refusing, and chooses one the tasks can only go into", () => {
    const into = { kind: "into" as const, message: "only into it", items: [] };
    const existing = {
      id: "p9",
      title: "shop",
      why: "id" as const,
      required: true,
    };
    const p = preview({ refusals: [into], existing });
    expect(shownRefusals(p, null)).toEqual([]);
    expect(requiredInto(p)).toBe("p9");
    expect(
      requiredInto(
        preview({
          existing: { ...existing, why: "repository", required: false },
        }),
      ),
    ).toBeNull();
    // Without a project there to ask about, or with an answer the server refused, it shows.
    expect(shownRefusals(preview({ refusals: [into] }), null)).toEqual([into]);
    expect(shownRefusals(p, "p9")).toEqual([into]);
  });

  it("lists what else the move does, leaving out what doesn't happen", () => {
    expect(projectMoveNotes(preview())).toEqual([]);
    const notes = projectMoveNotes(
      preview({
        renumbered: [{ taskId: "t1", title: "Fix it", from: "#1", to: "#7", back: false }],
        lostLinks: [
          {
            kind: "blocked-by",
            task: "#2 Build",
            other: "#5 Design",
            otherProject: "web",
          },
        ],
        copied: { labels: ["ui"] },
        switchedOff: { recurring: 2, switches: 0 },
        missingImages: 1,
      }),
    );
    expect(notes).toEqual([
      {
        title: "1 of them gets a new number: “Personal” has used its number already.",
        rows: [{ number: "#1 → #7", title: "Fix it" }],
      },
      {
        title: "1 link to tasks of other projects is dropped.",
        rows: [{ number: "#2", title: "Build is blocked by #5 Design", detail: "web" }],
      },
      {
        title: "“Personal” is given 1 label colour it doesn't have.",
        rows: [{ title: "ui" }],
      },
      {
        title: "2 recurring tasks are off there until you turn them on.",
        rows: [],
      },
      { title: "1 image has no file here, and moves without one.", rows: [] },
    ]);
  });

  it("names a new board as the new board", () => {
    const [note] = projectMoveNotes(preview({ to: null, copied: { labels: ["ui"] } }));
    expect(note?.title).toBe("The new board is given 1 label colour it doesn't have.");
  });
});

describe("the result", () => {
  const result: ProjectMoveResult = {
    moveId: "m1",
    board: { id: "personal", name: "Personal", path: "/b/personal/" },
    projectId: "p1",
    tasks: 12,
    renumbered: 2,
    images: { copied: 3, missing: 1 },
    folders: [
      { machine: "laptop", done: true, note: null },
      { machine: "desk", done: false, note: null },
    ],
  };

  it("says what moved, and each machine's folder", () => {
    expect(projectMovedLine(result)).toBe(
      "Moved 12 tasks to “Personal”; 2 tasks got new numbers. 1 image had no file to copy.",
    );
    expect(
      projectMovedLine({
        ...result,
        renumbered: 0,
        images: { copied: 0, missing: 0 },
      }),
    ).toBe("Moved 12 tasks to “Personal”.");
    // Those left to do first.
    expect(foldersLeft(result)).toEqual({
      title: "Its folder has to be chosen again on 1 of 2 machines.",
      rows: [{ title: "desk: choose its folder again there." }, { title: "laptop: the folder is chosen there too." }],
    });
    expect(
      foldersLeft({ folders: [{ machine: "laptop", done: true, note: "laptop runs an old version; update it" }] }),
    ).toEqual({
      title: "Its folder is chosen there too, but 1 machine needs a look.",
      rows: [{ title: "laptop: the folder is chosen there too. laptop runs an old version; update it" }],
    });
    // A warning is said in the title, and comes before the machines with nothing to do.
    expect(
      foldersLeft({
        folders: [
          { machine: "shuttle", done: true, note: null },
          { machine: "laptop", done: true, note: "Update it." },
          { machine: "desk", done: false, note: null },
        ],
      }),
    ).toEqual({
      title: "Its folder has to be chosen again on 1 of 3 machines, and 1 more needs a look.",
      rows: [
        { title: "desk: choose its folder again there." },
        { title: "laptop: the folder is chosen there too. Update it." },
        { title: "shuttle: the folder is chosen there too." },
      ],
    });
    expect(foldersLeft({ folders: [{ machine: "shuttle", done: true, note: null }] })?.title).toBe(
      "Its folder is chosen there too, on 1 machine.",
    );
    expect(foldersLeft({ folders: [] })).toBeNull();
  });
});
