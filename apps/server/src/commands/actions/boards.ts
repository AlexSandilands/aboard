import { nextHue, TASK_STATUSES, type ListedBoard, type TaskStatus } from "@repo/contracts";
import { AppError, notFound } from "../../errors.ts";
import { boardUrlOf } from "../../config.ts";
import { ago, columns, facts, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

/** A board by its id, its name, or its name as an address has it. */
function boardNamed(on: CommandOn, named: string): ListedBoard {
  const { boards } = serverOf(on);
  const all = boards.list();
  const wanted = named.trim();
  const byId = all.find((b) => b.id === wanted);
  if (byId) return byId;
  const byName = all.filter((b) => b.name.toLowerCase() === wanted.toLowerCase());
  if (byName.length > 1) {
    const ids = byName.map((b) => `${b.id} (${stateOf(b)})`).join(", ");
    throw new AppError("CONFLICT", `Several boards are called ${named}. Name one by its id: ${ids}`);
  }
  const found = byName[0] ?? all.find((b) => b.id === boards.atAddress(wanted));
  if (!found) throw notFound("Board", named);
  return found;
}

/** The address of its pages, for whoever opens them in a browser. */
const urlOf = (on: CommandOn, board: Pick<ListedBoard, "path">): string =>
  boardUrlOf({ ...on.ctx.config, pagePath: () => board.path.replace(/\/$/, "") });

const stateOf = ({ state, moved }: ListedBoard): string =>
  moved ? "moved" : state === "failed" ? "can't be opened" : state;

const tasksOf = ({ taskCount }: ListedBoard): string => (taskCount === null ? "" : plural(taskCount, "task"));

interface ShownBoard extends ListedBoard {
  url: string;
  /** Its tasks that aren't archived, by status; null when it can't be read. */
  counts: Record<TaskStatus, number> | null;
}

/** What a board has, for the question about it. */
const aboutBoard = (board: ListedBoard) => [
  { label: "Board", value: board.name },
  ...(board.taskCount === null ? [] : [{ label: "Tasks", value: String(board.taskCount) }]),
  ...(board.lastUsedAt ? [{ label: "Last used", value: ago(board.lastUsedAt) }] : []),
];

export const boardActions = [
  action("boards list", {
    run: (_args, on) => ({
      boards: serverOf(on)
        .boards.list()
        .map((b) => ({ ...b, url: urlOf(on, b) })),
    }),
    text: ({ boards }) =>
      columns(
        boards.map((b) => [
          b.isDefault ? "*" : " ",
          b.name,
          b.id,
          stateOf(b),
          tasksOf(b),
          b.lastUsedAt ? `used ${ago(b.lastUsedAt)}` : "",
        ]),
      ),
  }),

  action("boards show", {
    run: (args, on): ShownBoard => {
      const board = boardNamed(on, args.board);
      const read = serverOf(on)
        .boards.readable()
        .find((b) => b.id === board.id);
      const tasks = read?.ctx.services.board.snapshot().tasks.filter((t) => !t.archivedAt && t.kind !== "epic");
      const counts = tasks
        ? (Object.fromEntries(
            TASK_STATUSES.map(({ value }) => [value, tasks.filter((t) => t.status === value).length]),
          ) as Record<TaskStatus, number>)
        : null;
      return { ...board, url: urlOf(on, board), counts };
    },
    text: (b) =>
      lines(
        b.name,
        facts([
          ["Id", b.id],
          ["Address", b.url],
          ["State", stateOf(b)],
          ["Problem", b.error],
          ["Moved to", b.moved?.to],
          ["Tasks", b.counts && TASK_STATUSES.map((s) => `${s.label} ${b.counts![s.value]}`).join(", ")],
          ["Last used", b.lastUsedAt && ago(b.lastUsedAt)],
          ["Made", ago(b.createdAt)],
        ]),
      ),
  }),

  action("boards create", {
    run: async ({ name }, on) => {
      const { boards } = serverOf(on);
      const made = await boards.create({ name, color: nextHue(boards.list().map((b) => b.color)) });
      return { ...made, url: urlOf(on, made) };
    },
    text: (b) => `Made the board ${b.name} (${b.id}).\n${b.url}`,
  }),

  action("boards rename", {
    prepare: (args, on) => ({ ...args, board: boardNamed(on, args.board).id }),
    run: ({ board, name }, on) => {
      const was = boardNamed(on, board).name;
      const now = serverOf(on).boards.update(board, { name });
      return { ...now, was, url: urlOf(on, now) };
    },
    text: (b) => `${b.was} is called ${b.name} now.\n${b.url}`,
  }),

  action("boards archive", {
    prepare: (args, on) => {
      const board = boardNamed(on, args.board);
      if (board.state === "archived") throw new AppError("CONFLICT", `${board.name} is archived already`);
      // What would be refused after the yes is refused now.
      const others = serverOf(on).boards.list();
      if (!others.some((b) => b.id !== board.id && b.state === "open")) {
        throw new AppError("CONFLICT", `${board.name} is the only board that runs: make or restore another first`);
      }
      return { board: board.id };
    },
    ask: ({ board: id }, on) => {
      const board = boardNamed(on, id);
      return {
        title: `Archive the board “${board.name}”?`,
        body: "It becomes read-only, and Sail and its automations stop on it. Nothing is deleted, and it can be restored at any time.",
        facts: aboutBoard(board),
        yes: "Archive board",
      };
    },
    run: ({ board }, on) => serverOf(on).boards.archive(board),
    text: (b) => `Archived ${b.name}. \`boards restore\` makes it run again.`,
  }),

  action("boards restore", {
    prepare: (args, on) => {
      const board = boardNamed(on, args.board);
      if (board.state === "open") throw new AppError("CONFLICT", `${board.name} is open already`);
      return { board: board.id };
    },
    ask: ({ board: id }, on) => {
      const board = boardNamed(on, id);
      return {
        title: `Make the board “${board.name}” run again?`,
        body: board.moved
          ? `It moved to ${board.moved.to}. Here it goes on from how it was then, apart from the copy there, and with Sail paused.`
          : "Agents can work on it again, and what is switched on for it in Sail starts again too.",
        facts: aboutBoard(board),
        yes: "Restore board",
      };
    },
    run: async ({ board }, on) => {
      const restored = await serverOf(on).boards.restore(board);
      return { ...restored, url: urlOf(on, restored) };
    },
    text: (b) => `${b.name} runs again.\n${b.url}`,
  }),

  action("boards delete", {
    // What would be refused after the yes is refused now.
    prepare: (args, on) => {
      const board = boardNamed(on, args.board);
      if (board.state === "open") {
        throw new AppError("CONFLICT", `${board.name} is running. Archive it first, with \`boards archive\``);
      }
      const others = serverOf(on).boards.list();
      if (others.every((b) => b.id === board.id || b.state === "archived")) {
        throw new AppError("CONFLICT", `${board.name} is the only board that isn't archived, so it can't be deleted`);
      }
      return { board: board.id };
    },
    ask: async ({ board: id }, on) => {
      const board = boardNamed(on, id);
      const backup = serverOf(on).backup();
      const saved = backup?.view().repository
        ? await backup.boards().then(
            (all) => all.find((b) => b.boardId === id) ?? null,
            () => null,
          )
        : null;
      return {
        title: `Delete the board “${board.name}” for good?`,
        body: saved
          ? "Its tasks, plans, notes and images are deleted from Cortex. The backup keeps it as it was last saved."
          : "Its tasks, plans, notes and images are deleted from Cortex. This can't be undone: no backup of it was found on GitHub.",
        facts: [
          ...aboutBoard(board),
          { label: "Last backup", value: saved?.savedAt ? ago(saved.savedAt) : "none found on GitHub" },
        ],
        yes: "Delete board",
      };
    },
    run: async ({ board: id }, on) => {
      const { name } = boardNamed(on, id);
      await serverOf(on).boards.delete(id, name);
      return { id, name };
    },
    text: (b) => `Deleted the board ${b.name}.`,
  }),
];
