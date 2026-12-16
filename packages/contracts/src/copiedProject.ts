import { z } from "zod";

/** A project as a runner needs it: the board's id for it, and the repository it is, by its remote. */
export const CopiedProject = z.object({
  id: z.string(),
  title: z.string(),
  /** The URL to clone from, as the board's checkout has it; null for a project with no repository. */
  remoteUrl: z.string().nullable(),
  /** `host/owner/repo`, lower case: what makes two checkouts the same project, whatever their paths. */
  remote: z.string().nullable(),
  /**
   * For a project with no repository, keyed by a machine and a folder there (cortex.md#projects-by-machine-and-folder):
   * that folder, sent only to its machine, which works in it. Absent otherwise.
   */
  folder: z.string().nullable().optional(),
});
export type CopiedProject = z.infer<typeof CopiedProject>;
