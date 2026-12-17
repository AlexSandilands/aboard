import { z } from "zod";
import { verifyFilePath } from "./brand.ts";

// A repository's verify step: the one command that proves a branch builds and its tests pass, committed by the repo's
// owner at `verifyFilePath()`. A machine reads it from the commit it checks and runs it there with no shell; Cortex only
// ever asks a machine to run "this project's verify step" and never sends a command line. Unlike a checklist's checks,
// which only ask a tool its version (checkRefusal), it runs whatever the repo's own scripts do: it is the repo's code,
// which agents on that machine run already, and takes effect only once the owner commits it.

export const VERIFY_TIMEOUT_DEFAULT_MINUTES = 20;
export const VERIFY_TIMEOUT_MAX_MINUTES = 60;

/** One argument, or the program: any text but empty or holding a NUL, which no OS passes through. */
const VerifyArg = z
  .string()
  .min(1)
  .max(1_000)
  .refine((arg) => !arg.includes("\0"), "can't hold a NUL character");

/** The file's contents. Strict, so a misspelt key reads as an invalid file rather than as the default. */
export const RepoVerifyStep = z
  .object({
    /** The program, then its arguments, run in the repository's root with no shell: `["pnpm", "check"]`. */
    command: z.array(VerifyArg).min(1).max(64),
    /** How long it may run before it is stopped and counts as failed. */
    timeoutMinutes: z.number().int().min(1).max(VERIFY_TIMEOUT_MAX_MINUTES).default(VERIFY_TIMEOUT_DEFAULT_MINUTES),
  })
  .strict();
export type RepoVerifyStep = z.infer<typeof RepoVerifyStep>;

/** The file as the owner commits it. */
export const verifyFileText = (step: RepoVerifyStep): string =>
  `${JSON.stringify({ command: step.command, timeoutMinutes: step.timeoutMinutes }, null, 2)}\n`;

/** The command as the user reads it. Nothing runs it as one line: the program gets its arguments. */
export const verifyCommandLine = (command: readonly string[]): string =>
  command.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg))).join(" ");

/**
 * The verify file's text read: its step, or why it isn't one. An invalid file is not "no verify step": whoever runs it
 * counts it as a failed one, with this reason as its output.
 */
export function readVerifyFile(text: string): { ok: true; step: RepoVerifyStep } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: `${verifyFilePath()} isn't JSON: ${(error as Error).message}` };
  }
  const parsed = RepoVerifyStep.safeParse(json);
  if (parsed.success) return { ok: true, step: parsed.data };
  const issue = parsed.error.issues[0]!;
  const where = issue.path.length ? issue.path.join(".") : "the file";
  return { ok: false, error: `${verifyFilePath()}: ${where} ${issue.message}` };
}
