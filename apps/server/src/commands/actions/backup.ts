import {
  backupFailure,
  backupTaskNumber,
  type BackedUpBoard,
  type BackupDiff,
  type BackupHistory,
  type Backups,
  type BackupTaskNumber,
  type CommandArgs,
  type RestoreBoardResult,
  type RestoreTasksResult,
} from "@repo/contracts";
import type { CortexBackup } from "../../cortexBackup/index.ts";
import type { Agreed, SavedBoards } from "../../cortexBackup/restore.ts";
import { AppError } from "../../errors.ts";
import { currentRequester } from "../../services/requester.ts";
import { ago, columns, facts, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

const WHERE = "Settings → Backups";
/** What refuses a command names this many tasks or boards. A question names them all: the yes is for each. */
const NAMED = 8;

function backupOf(on: CommandOn): CortexBackup {
  const backup = serverOf(on).backup();
  if (!backup) throw new AppError("NOT_FOUND", "This Cortex keeps no backup");
  return backup;
}

/** The backup, where one to GitHub is set up: that is what can be looked into and restored from. */
function repositoryOf(on: CommandOn): CortexBackup {
  const backup = backupOf(on);
  if (!backup.view().repository) {
    throw new AppError(
      "CONFLICT",
      `No GitHub repository is connected for backups. Connect one on the board, in ${WHERE}`,
    );
  }
  return backup;
}

/** A backed up board by its folder, its name, or the id of the board here. */
async function saved(on: CommandOn, named: string): Promise<BackedUpBoard> {
  const all = await repositoryOf(on).boards();
  const wanted = named.trim().toLowerCase();
  const exact = all.find((b) => b.folder.toLowerCase() === wanted || b.boardId === named.trim());
  if (exact) return exact;
  const byName = all.filter((b) => b.name.toLowerCase() === wanted);
  if (byName.length > 1) {
    const folders = byName.map((b) => b.folder).join(", ");
    throw new AppError("CONFLICT", `Several backed up boards are called ${named}. Name one by its folder: ${folders}`);
  }
  if (!byName[0]) {
    const known = all.map((b) => b.folder).join(", ") || "none yet";
    throw new AppError("NOT_FOUND", `The backup has no board ${named}. It has: ${known}`);
  }
  return byName[0];
}

/** One backup of a board, so that a yes is for that one, and not for one made meanwhile. */
async function commitOf(on: CommandOn, folder: string, commit: string | undefined): Promise<string> {
  if (commit) return commit;
  const [latest] = (await repositoryOf(on).history(folder)).commits;
  if (!latest) throw new AppError("NOT_FOUND", `The backup has nothing of ${folder} yet`);
  return latest.commit;
}

const savedText = (board: BackedUpBoard): string =>
  board.boardId ? (board.archived ? "here, archived" : "here") : board.broughtBackAs ? "brought back" : "not here";

/** When the backup `commit` was made, from its latest page of backups; null for an older one. */
async function madeAt(on: CommandOn, folder: string, commit: string): Promise<string | null> {
  const { commits } = await repositoryOf(on).history(folder);
  return commits.find((c) => c.commit.startsWith(commit))?.committedAt ?? null;
}

const named = (all: readonly string[]): string =>
  all.length > NAMED ? `${all.slice(0, NAMED).join(", ")} and ${all.length - NAMED} more` : all.join(", ");

/** Refuses `--replace-starter` where the boards that come would be added beside the ones here all the same. */
function refuseNoStarter(on: CommandOn, coming: ReadonlyArray<{ archived: boolean }>): void {
  if (!repositoryOf(on).view().starter) {
    throw new AppError(
      "CONFLICT",
      "Cortex has no empty board to replace: its boards were used, or there are several. Leave out --replace-starter",
    );
  }
  if (coming.every((board) => board.archived)) {
    throw new AppError(
      "CONFLICT",
      "An archived board can't take the place of the one Cortex opens. Leave out --replace-starter",
    );
  }
}

/** What a question says of boards that come beside the others, or in place of the starter board. */
function comingText(on: CommandOn, count: number, replaceStarter: boolean): string {
  const [they, take, their, are] = count === 1 ? ["It", "takes", "its", "is"] : ["They", "take", "their", "are"];
  const where = replaceStarter
    ? `${they} ${take} the place of the empty board Cortex started with, which is deleted, and ${their} settings that of Cortex's own. If that board was used meanwhile, ${they.toLowerCase()} ${are} added beside it instead.`
    : "The boards you have don't change.";
  // As the pages say it: what comes may have automations that are on.
  const sail = on.services.sail.status().paused ? "" : " Sail is paused on every board until you resume it.";
  return `${where}${sail}`;
}

const label = (number: BackupTaskNumber): string => `#${number}`;

function statusText({ repository, bucket, status, unread, boards, waiting }: Backups): string {
  if (!repository && !bucket) return `Nothing is backed up. Connect a GitHub repository on the board, in ${WHERE}.`;
  return lines(
    facts([
      ["GitHub", repository ? repository.name : `not connected (${WHERE} on the board)`],
      ["Boards", repository && `${plural(boards, "board")}${waiting ? `, ${waiting} not saved yet` : ""}`],
      ["Last backup", repository && (status.lastSuccessAt ? ago(status.lastSuccessAt) : "none yet")],
      ["Running now", repository && status.running && "yes"],
      ["Failing", status.failingSince && `for a while: first ${ago(status.failingSince)}`],
      ["Problem", status.lastError && backupFailure(status.lastError)],
      ["Held", repository?.held && `until you say in ${WHERE} that the repository may be public`],
      ["Key", repository && !repository.keyReadable && `can't be read any more. Replace it in ${WHERE}`],
      ["Bucket", bucket?.name],
      [
        "Bucket copy",
        bucket &&
          (bucket.database.error ?? (bucket.database.lastCopiedAt ? ago(bucket.database.lastCopiedAt) : "none yet")),
      ],
      [
        "Bucket images",
        bucket && (bucket.images.error ?? `${bucket.images.copied} copied, ${bucket.images.waiting} waiting`),
      ],
    ]),
    ...unread.map((b) => `${b.name} couldn't be read, so its last backup stays: ${b.error}`),
  );
}

/** What a yes to a restore is for: the whole commit, and where it goes (`Agreed`). */
type RestoreAsked = CommandArgs<"backup restore"> & { commit: string; agreed: Agreed };
type BringBackAsked = CommandArgs<"backup bring-back"> & { agreed: Pick<SavedBoards, "repository" | "commit"> };

export const backupActions = [
  action("backup status", {
    run: (_args, on): Backups => backupOf(on).view(),
    text: statusText,
  }),

  action("backup run", {
    prepare: (args, on) => {
      const { repository } = repositoryOf(on).view();
      if (repository?.held) {
        throw new AppError(
          "CONFLICT",
          `Backups are held, as ${repository.name} is or may be public. Look at it on the board, in ${WHERE}, and go on there if that is right`,
        );
      }
      return args;
    },
    run: async (_args, on) => {
      const view = await backupOf(on).run();
      if (view.status.lastError) {
        throw new AppError("CONFLICT", `The backup didn't work. ${backupFailure(view.status.lastError)}`);
      }
      return view;
    },
    text: (view) =>
      lines(
        `Backed up ${plural(view.boards - view.unread.length, "board")} to ${view.repository?.name ?? "GitHub"}.`,
        ...view.unread.map((b) => `${b.name} couldn't be read, so its last backup stays: ${b.error}`),
      ),
  }),

  action("backup boards", {
    run: async (_args, on) => ({ boards: await repositoryOf(on).boards() }),
    text: ({ boards }) =>
      boards.length === 0
        ? "The backup has no boards yet. `backup run` saves them now."
        : columns(
            boards.map((b) => [
              b.folder,
              b.name,
              plural(b.tasks, "task"),
              b.savedAt ? `saved ${ago(b.savedAt)}` : "",
              savedText(b),
            ]),
          ),
  }),

  action("backup history", {
    run: async ({ board, before }, on): Promise<BackupHistory & { folder: string }> => {
      const { folder } = await saved(on, board);
      return { folder, ...(await repositoryOf(on).history(folder, before)) };
    },
    text: ({ commits, more, folder }) =>
      lines(
        commits.length === 0
          ? "No backups."
          : columns(commits.map((c) => [c.shortCommit, ago(c.committedAt), c.committedAt, c.subject])),
        more && `More: \`backup history ${folder} --before ${commits.at(-1)?.commit}\``,
      ),
  }),

  action("backup diff", {
    run: async ({ board, commit }, on): Promise<BackupDiff & { folder: string }> => {
      const { folder } = await saved(on, board);
      return { folder, ...(await repositoryOf(on).diff({ folder, ...(commit ? { commit } : {}) })) };
    },
    text: ({ commit, counts, tasks, folder }) =>
      lines(
        `Backup ${commit.slice(0, 7)} of ${folder} has ${plural(counts.backup, "task")}, the board ${counts.board}.`,
        tasks.length === 0 && "Nothing is gone from the board or changed since.",
        tasks.length > 0 &&
          columns(
            tasks.map((t) => [
              t.change === "missing" ? (t.movedAway ? "moved" : "gone") : "changed",
              label(t.number),
              t.title,
            ]),
          ),
        tasks.some((t) => !t.movedAway) &&
          `Put some back: \`backup restore ${folder} --commit ${commit.slice(0, 7)} --task <number>\``,
      ),
  }),

  action("backup restore", {
    async prepare(args, on): Promise<RestoreAsked> {
      const { folder, name, boardId, archived } = await saved(on, args.board);
      // What would be refused after the yes is refused now.
      if (boardId && archived) {
        throw new AppError("CONFLICT", `${name} is archived. Make it run again first, with \`boards restore\``);
      }
      if (args.replaceStarter && (args.tasks || boardId)) {
        throw new AppError(
          "VALIDATION",
          `--replace-starter is for a whole board that isn't on Cortex${boardId ? `, and ${name} is` : ""}`,
        );
      }
      const agreed = await repositoryOf(on).agreeOn(folder);
      const source = { folder, commit: await commitOf(on, folder, args.commit) };
      let commit: string;
      if (args.tasks) {
        const diff = await repositoryOf(on).diff(source);
        ({ commit } = diff);
        const { tasks } = diff;
        const numbers = args.tasks.map(backupTaskNumber);
        const known = new Map(tasks.map((t) => [t.number, t]));
        const same = numbers.filter((n) => !known.has(n));
        if (same.length > 0) {
          throw new AppError(
            "VALIDATION",
            `${named(same.map(label))}: not in this backup, or the board has it as it was. \`backup diff ${folder}${args.commit ? ` --commit ${args.commit}` : ""}\` lists what can be put back`,
          );
        }
        const moved = numbers.flatMap((n) => {
          const to = known.get(n)?.movedAway?.board.name;
          return to ? [`${label(n)} (now on ${to})`] : [];
        });
        if (moved.length > 0) {
          throw new AppError("CONFLICT", `${named(moved)}: moved to another board, so it can't be put back here`);
        }
      } else {
        // Read as it was then, so that a backup that doesn't have the board is refused too.
        const then = await repositoryOf(on).inBackup(source);
        ({ commit } = then);
        if (args.replaceStarter) refuseNoStarter(on, [then]);
      }
      return { ...args, board: folder, commit, agreed };
    },
    async ask({ board: folder, commit, tasks, replaceStarter = false, agreed }, on) {
      const board = await saved(on, folder);
      const at = await madeAt(on, folder, commit);
      const which = [
        { label: "Board", value: board.name },
        { label: "Backup", value: `${commit.slice(0, 7)}${at ? `, made ${ago(at)}` : ""}` },
      ];
      if (tasks) {
        const { tasks: differing } = await repositoryOf(on).diff({ folder, commit });
        const wanted = new Set(tasks.map(backupTaskNumber));
        return {
          title: `Put ${plural(tasks.length, "task")} on “${board.name}” back from a backup?`,
          body: "They become what the backup has. What changed in them since is lost.",
          facts: [
            ...which,
            ...differing
              .filter((t) => wanted.has(t.number))
              .map((t) => ({ label: `Task ${label(t.number)}`, value: t.title })),
          ],
          yes: tasks.length === 1 ? "Restore task" : "Restore tasks",
        };
      }
      if (agreed.onto === null) {
        return {
          title: `Add the board “${board.name}” from the backup?`,
          body: `It isn't on Cortex, so it is added as a board of its own, as it was then. ${comingText(on, 1, replaceStarter)}`,
          facts: [
            ...which,
            { label: "Tasks", value: String((await repositoryOf(on).inBackup({ folder, commit })).tasks) },
          ],
          yes: "Add board",
        };
      }
      const { counts, tasks: differing } = await repositoryOf(on).diff({ folder, commit });
      const moved = differing.filter((t) => t.movedAway).length;
      return {
        title: `Put the whole board “${board.name}” back as it was?`,
        body: `Everything on it becomes what the backup has, and what was made or changed since is gone from it. ${
          agreed.shared ? "Cortex's settings and automations go back with it. " : ""
        }Cortex keeps a copy of the board as it is now.`,
        facts: [
          ...which,
          { label: "Tasks now", value: String(counts.board) },
          { label: "Tasks in the backup", value: String(counts.backup) },
          ...(moved > 0
            ? [{ label: "Moved away", value: `${plural(moved, "task")}, which this brings back as a second copy` }]
            : []),
        ],
        yes: "Restore board",
      };
    },
    async run(
      { board: folder, commit, tasks, replaceStarter = false, agreed },
      on,
    ): Promise<{ tasks: RestoreTasksResult["results"] } | RestoreBoardResult> {
      const backup = repositoryOf(on);
      if (!tasks) return backup.restoreBoard({ folder, commit, replaceStarter }, requesterNow(on), agreed);
      const numbers = tasks.map(backupTaskNumber);
      const { results } = await backup.restoreTasks({ folder, commit, numbers }, on.actor(), agreed);
      if (results.every((r) => !r.ok)) {
        throw new AppError("CONFLICT", results.map((r) => `${label(r.number)}: ${r.error}`).join("; "));
      }
      return { tasks: results };
    },
    text: (done) =>
      "tasks" in done
        ? done.tasks
            .map((r) =>
              r.ok
                ? `Restored ${label(r.number)}${r.boardNumber !== r.number ? ` as #${r.boardNumber}` : ""}.`
                : `${label(r.number)} wasn't restored: ${r.error}`,
            )
            .join("\n")
        : lines(
            done.added ? `Added the board ${done.board.name}.` : `Restored the board ${done.board.name}.`,
            done.safetyCopy && `As it was before: ${done.safetyCopy}, on Cortex's computer.`,
          ),
  }),

  action("backup bring-back", {
    async prepare(args, on): Promise<BringBackAsked> {
      const boards = await Promise.all(args.boards.map((name) => saved(on, name)));
      const here = boards.filter((b) => b.boardId ?? b.broughtBackAs);
      if (here.length > 0) {
        throw new AppError(
          "CONFLICT",
          `${named(here.map((b) => b.name))}: on Cortex already. \`backup restore\` puts a board here back as it was`,
        );
      }
      const folders = [...new Set(boards.map((b) => b.folder))];
      const { repository, commit, boards: then } = await repositoryOf(on).savedBoards(folders);
      if (args.replaceStarter) refuseNoStarter(on, then);
      return { ...args, boards: folders, agreed: { repository, commit } };
    },
    async ask({ boards: folders, replaceStarter = false, agreed }, on) {
      const { boards } = await repositoryOf(on).savedBoards(folders, agreed.commit);
      return {
        title: `Bring back ${boards.length === 1 ? `the board “${boards[0]!.name}”` : `${boards.length} boards`}?`,
        body: `Cortex adds ${boards.length === 1 ? "it as it was" : "them as they were"} last saved. ${comingText(on, boards.length, replaceStarter)}`,
        facts: boards.map((b) => ({
          label: b.name,
          value: `${plural(b.tasks, "task")}${b.savedAt ? `, saved ${ago(b.savedAt)}` : ""}`,
        })),
        yes: boards.length === 1 ? "Bring board back" : "Bring boards back",
      };
    },
    run: ({ boards, replaceStarter = false, agreed }, on) =>
      repositoryOf(on).bringBack({ folders: boards, replaceStarter }, requesterNow(on), agreed),
    text: ({ boards }) => `Brought back ${boards.map((b) => `${b.name} (${b.id})`).join(", ")}.`,
  }),
];

/** Whoever it runs for: after a yes, the owner who gave it. */
const requesterNow = (on: CommandOn) => currentRequester() ?? on.caller.requester;
