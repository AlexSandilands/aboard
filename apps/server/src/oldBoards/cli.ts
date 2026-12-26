import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  BOARDS_SETTINGS_PLACE,
  BRAND,
  SERVER_LAUNCHER_NAME,
  boardFileName,
  brandEnv,
  broughtBoardLine,
  heldNoteLine,
  migrationProjectLine,
  oldFolderSummary,
  oldWorktreeWork,
  type BoardFileHeader,
  type OldFolderReport,
} from "@repo/contracts";
import { defaultHomeDir } from "../config.ts";
import { defaultRunGit, type RunGit } from "../integrations/backup/backup.ts";
import { readInstanceId } from "../instance.ts";
import { writeBoardFile } from "./file.ts";
import { hasOldData, oldDataDirOf, readOldFolder } from "./folder.ts";

// `<id>-server old-boards`: the old board server's folder at a terminal. It shows what is there and writes its
// boards to a board file, to import on a Cortex elsewhere. A Cortex on this computer reads the folder itself.

export const OLD_BOARDS_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} old-boards                  what this computer's board server from before Cortex has
  ${SERVER_LAUNCHER_NAME} old-boards export [file]    write its boards to a board file, to import on a Cortex elsewhere
                                          under ${BOARDS_SETTINGS_PLACE} (default: a file in your home folder)`;

/** The installs of this computer's runners, which have its folders: the background service's, and the old board's own. */
export const ownRunners = (env: NodeJS.ProcessEnv = process.env): string[] =>
  [env[brandEnv("RUNNER_HOME")] || defaultHomeDir("runner")].flatMap((home) => readInstanceId(home) ?? []);

/** What the folder has, as lines for a terminal. */
export function reportLines(report: OldFolderReport): string[] {
  const lines = [`${BRAND.name}'s board server from before Cortex, in ${report.dataDir}:`, oldFolderSummary(report)];
  if (report.refusal) return lines;
  for (const board of report.boards) {
    lines.push("", `  ${broughtBoardLine(board)}`);
    for (const project of board.projects) lines.push(`    ${migrationProjectLine(project)}`);
    for (const note of board.held) lines.push(`    ${heldNoteLine(note)}`);
    if (board.missingImages > 0) lines.push(`    ${board.missingImages} image(s) have no file and can't come`);
  }
  if (report.movedAlready.length > 0) lines.push("", `On a Cortex already: ${report.movedAlready.join(", ")}`);
  for (const line of report.unreadable) lines.push(`Can't be read: ${line}`);
  if (report.machines.length > 0) {
    lines.push(
      "",
      "Machines aren't contacted. Each joins Cortex again: run on it, with a code from Cortex's Add machine:",
    );
    for (const machine of report.machines) lines.push(`  ${machine.name}: ${machine.command}`);
  }
  if (report.worktrees.length > 0) {
    lines.push("", "Work not committed or not pushed in Sail's worktrees and clones stays where it is:");
    for (const tree of report.worktrees) lines.push(`  ${tree.path} (${oldWorktreeWork(tree)})`);
  }
  if (report.backups.length > 0) {
    lines.push("", `Its backup to GitHub (${report.backups.join(", ")}) doesn't come: connect one on Cortex.`);
  }
  return lines;
}

/**
 * Writes the old folder's boards to a board file at `path`, with this computer's name and runners, so the Cortex it is
 * imported on sets the folders on this computer's runner once it is one of its machines. Throws the folder's refusal.
 */
export async function exportOldFolder(
  dir: string,
  path: string,
  {
    runGit = defaultRunGit,
    runners = ownRunners(),
    now = new Date(),
  }: { runGit?: RunGit; runners?: string[]; now?: Date } = {},
): Promise<{ header: BoardFileHeader; report: OldFolderReport }> {
  const read = await readOldFolder(dir, { runGit, cortexUrl: null, ownRunners: runners });
  if (read.report.refusal) throw new Error(read.report.refusal);
  if (read.boards.length === 0) throw new Error(oldFolderSummary(read.report));
  const header = await writeBoardFile(
    path,
    read.boards.map((b) => ({
      name: b.preview.name,
      color: b.preview.color,
      archived: b.preview.archived,
      dump: b.dump,
      extras: b.extras,
      images: b.images,
      attachmentsDir: b.attachmentsDir,
      folders: b.folders,
      held: b.preview.held,
    })),
    {
      from: "old-folder",
      computer: hostname() || null,
      runners,
      machines: read.report.machines,
      worktrees: read.report.worktrees,
      backups: read.report.backups,
      now,
    },
  );
  return { header, report: read.report };
}

/** The lines that say where a file is and how to import it. */
export const importLines = (path: string, header: BoardFileHeader): string[] => [
  `Wrote ${header.boards.length} board(s) to ${path}.`,
  `On your Cortex, open ${BOARDS_SETTINGS_PLACE} › Add from a file and choose that file.`,
  "It holds the boards' whole history and this computer's T3 Code token: keep it private, and delete it once it is",
  "imported.",
];

export async function runOldBoardsCommand(
  args: string[],
  { env = process.env, out = (line: string) => console.log(line) } = {},
): Promise<number> {
  const dir = oldDataDirOf(env);
  const [command, file, ...rest] = args;
  if (rest.length > 0 || (command !== undefined && command !== "export") || (command === undefined && file)) {
    out(OLD_BOARDS_USAGE);
    return 2;
  }
  if (!hasOldData(dir)) {
    out(`There is no board server from before Cortex on this computer (looked in ${dir}).`);
    return 1;
  }
  try {
    if (command === undefined) {
      const read = await readOldFolder(dir, { runGit: defaultRunGit, cortexUrl: null, ownRunners: ownRunners(env) });
      for (const line of reportLines(read.report)) out(line);
      return read.report.refusal ? 1 : 0;
    }
    const path = resolve(file ?? join(homedir(), boardFileName(["boards"], new Date())));
    if (existsSync(path)) {
      out(`${path} is there already. Name another file.`);
      return 1;
    }
    const { header, report } = await exportOldFolder(dir, path, { runners: ownRunners(env) });
    for (const line of importLines(path, header)) out(line);
    if (report.machines.length > 0) {
      out("Machines aren't contacted. Each joins Cortex again: run on it, with a code from Cortex's Add machine:");
      for (const machine of report.machines) out(`  ${machine.name}: ${machine.command}`);
    }
    return 0;
  } catch (error) {
    out(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
