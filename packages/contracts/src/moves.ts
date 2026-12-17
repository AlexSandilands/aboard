import { z } from "zod";
import { BackupRow } from "./backup.ts";

// What a board travels as when it is brought into Cortex (#410, docs/features/board-moves.md): its dump, its images by
// their hashes and, from an old board server, its history beside the dump.

/** An upload travels in pieces of at most this, so a proxy's limit on a body isn't met and a failed one is sent again. */
export const MOVE_PART_BYTES = 4 * 1024 * 1024;
/** The largest dump a board carries. Thousands of tasks are a few MB. */
export const MOVE_MAX_DUMP_BYTES = 256 * 1024 * 1024;

export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** An image as a board carries it, by its path in a board's attachments folder: `<task id>/<id>.<extension>`. */
export const MoveImage = z.object({
  path: z.string().regex(/^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.[a-z0-9]{1,8}$/),
  sha256: Sha256Hex,
  bytes: z.number().int().min(0),
});
export type MoveImage = z.infer<typeof MoveImage>;

// --- A board's history beside its dump, and what its projects become on Cortex (board-moves.md) ---

/**
 * Tables a board's dump leaves out as the server's own, which a migration carries as its owner's history: Sail's runs
 * and digests, the inbox, the feed, Orchestrate's requests, the PR reviews and imports. Rows that name a machine of the
 * old server lose its id and keep its name.
 */
export const MIGRATION_TABLES = [
  "sail_runs",
  "sail_digests",
  "sail_auto_pauses",
  "notifications",
  "social_posts",
  "task_session_requests",
  "repo_pr_reviews",
  "task_imports",
] as const;
export type MigrationTable = (typeof MIGRATION_TABLES)[number];

/**
 * What a migration's copy carries beside the board's dump, at the dump's schema version: it is upgraded with the dump.
 * Travels in the same JSON as the dump, under `migration`.
 */
export const MigrationExtras = z.object({
  tables: z.partialRecord(z.enum(MIGRATION_TABLES), z.array(BackupRow)),
  /** This computer's settings a dump leaves out, which mean the same on the Cortex this computer runs tasks for. */
  settings: z.array(BackupRow),
});
export type MigrationExtras = z.infer<typeof MigrationExtras>;

/** What a project of the old board becomes on Cortex. */
export const MigrationProjectFate = z.enum([
  /** Found by its repository; this computer's folder becomes its checkout on this computer's runner. */
  "repository",
  /** No repository: its folder on this computer's runner (cortex.md#projects-by-machine-and-folder). */
  "folder",
  /** Shares its repository with another project of the board, whose tasks it takes. */
  "combined",
  /** The General project, or one with neither repository nor folder: as it is. */
  "as-is",
]);
export type MigrationProjectFate = z.infer<typeof MigrationProjectFate>;

export const MigrationProject = z.object({
  id: z.string(),
  title: z.string(),
  archived: z.boolean(),
  fate: MigrationProjectFate,
  repository: z.string().nullable(),
  folder: z.string().nullable(),
  /** `combined`: the project of the same repository its tasks go into. */
  into: z.object({ id: z.string(), title: z.string() }).nullable(),
  tasks: z.number().int(),
});
export type MigrationProject = z.infer<typeof MigrationProject>;

// The words of what a project becomes, the same on Cortex's page and at the terminal (`<id>-server old-boards`).

/** What one project becomes on Cortex, in a line. */
export function migrationProjectLine(project: MigrationProject): string {
  const archived = project.archived ? " (archived)" : "";
  switch (project.fate) {
    case "repository":
      return `${project.title}${archived}: ${project.repository}${
        project.folder ? `, with ${project.folder} as this computer's checkout` : ""
      }`;
    case "folder":
      return `${project.title}${archived}: the folder ${project.folder} on this computer's machine`;
    case "combined":
      return `${project.title}${archived}: combined into ${project.into?.title ?? "another project"}, which has the same repository`;
    case "as-is":
      return `${project.title}${archived}: as it is`;
  }
}
