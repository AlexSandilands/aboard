import { z } from "zod";

/** An image file an agent on a machine named by its path there, read by the machine and sent with its call. */
export const CarriedFile = z.object({
  /** The path the agent gave, which the call's arguments still name. */
  path: z.string(),
  filename: z.string(),
  mime: z.string(),
  /** The file's bytes, base64. */
  data: z.string(),
});
export type CarriedFile = z.infer<typeof CarriedFile>;
