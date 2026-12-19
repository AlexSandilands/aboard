import { z } from "zod";
import { verifyFilePath } from "./brand.ts";

// A repository's verify step: the one command that proves a branch builds and its tests pass, committed by the repo's
// owner at `verifyFilePath()`. A machine reads it from the commit it checks and runs it there with no shell; Cortex only
// ever asks a machine to run "this project's verify step" and never sends a command line. Unlike a checklist's checks,
// which only ask a tool its version (checkRefusal), it runs whatever the repo's own scripts do: it is the repo's code,
// which agents on that machine run already, and takes effect only once the owner commits it: a PR whose merged head has
// a different file than its base branch, or whose own changes touch a file the command names, can't vouch for itself
// with it (`verifyChanged` in baseMergeCheck.ts).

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
  } catch {
    // Not the parser's message, which quotes the text: the file may be anything, and the reason goes to Cortex.
    return { ok: false, error: `${verifyFilePath()} isn't JSON` };
  }
  const parsed = RepoVerifyStep.safeParse(json);
  if (parsed.success) return { ok: true, step: parsed.data };
  const issue = parsed.error.issues[0]!;
  const where = issue.path.length ? issue.path.join(".") : "the file";
  return { ok: false, error: `${verifyFilePath()}: ${where} ${issue.message}`.slice(0, VERIFY_ERROR_MAX) };
}

/** How much of a verify step's output a machine sends back: the end, where a failure says why. */
export const VERIFY_TAIL_MAX = 4_096;
/** The longest reason a verify file isn't a verify step. */
export const VERIFY_ERROR_MAX = 1_000;
/** The longest path a machine reports a verify file at: `verifyFilePath()` is far shorter. */
export const VERIFY_PATH_MAX = 200;

/**
 * A verify step's run on a machine, at the commit it checked: whether the repository declares one there and, when it
 * does, how its run went. An invalid file is declared and failed, with no command and its reason as the tail.
 */
export const VerifyRun = z.discriminatedUnion("declared", [
  z.object({ declared: z.literal(false) }),
  z.object({
    declared: z.literal(true),
    /** Null when the file isn't a verify step (`tail` says why). Bounded as the file's own command is. */
    command: z.array(VerifyArg).min(1).max(64).nullable(),
    ok: z.boolean(),
    /** Null when it didn't end by itself (a timeout), or never started. */
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    /** How long it ran. */
    durationMs: z.number().int().nonnegative(),
    /** The end of what it printed, stdout and stderr interleaved, with secrets taken out. */
    tail: z.string().max(VERIFY_TAIL_MAX),
  }),
]);
export type VerifyRun = z.infer<typeof VerifyRun>;

/** "6m", "45s": how long a verify step ran, as a Logbook line or the web says it. */
export const verifyDuration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
};
