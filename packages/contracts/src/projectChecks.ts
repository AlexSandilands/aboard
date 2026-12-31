import { z } from "zod";
import { AgentHarness } from "./providers/agentSessions.ts";
import { defineMachineOperation } from "./fleet/machineOperations.ts";
import { CliEffort } from "./providers/modelTiers.ts";
import { RepoVerifyStep, VERIFY_ERROR_MAX, VERIFY_PATH_MAX, VerifyRun } from "./repoVerify.ts";
import { TokenUsage } from "./usage.ts";

// Each project's checklist on a machine (docs/features/fleet.md#a-projects-checklist, ADR 0021): checks of
// what the project needs there beyond the machine's own tools (pnpm, a Node version). An agent reads the repository
// once and proposes them as drafts; the user accepts each one; the board then runs the accepted ones on every machine
// the project is set up on, with no agent and no shell, and shows what is missing with how to fix it.

/**
 * How a check stands on a machine, as the machine's own checks do (MachineCheckState): passed, its program isn't
 * there, it ran and didn't show what it must, or it can't be told (not run yet, no answer).
 */
export const ProjectCheckState = z.enum(["ok", "missing", "failing", "unknown"]);
export type ProjectCheckState = z.infer<typeof ProjectCheckState>;

/** The most checks a project keeps, and the most one run on a machine runs. */
export const PROJECT_CHECKS_MAX = 20;
/** The most checks one proposal of the agent's adds: a long list is mostly guesses. */
export const PROJECT_PROPOSAL_MAX = 10;
/** How long one check may run on a machine before it is stopped and reads as not answered. */
export const PROJECT_CHECK_TIMEOUT_MS = 15_000;
/** How much of a check's stdout the machine sends back: the start, which is where a version is. */
export const PROJECT_CHECK_STDOUT_MAX = 2_000;
/** How often the board runs a project's checks on each machine it is set up on. */
export const PROJECT_CHECKS_INTERVAL_MS = 10 * 60_000;

/**
 * A program as a check names it: a bare name found on the PATH of a login shell on the machine (`node`, `pnpm`), never
 * a path, so a check can't run a file from the checkout.
 */
export const CHECK_PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
/**
 * One argument: letters, digits and `. _ : = @ + , -`. Nothing a shell or cmd.exe would read as anything but text, so
 * the same check runs the same way through a Windows `.cmd` shim; and no `/`, so no argument is a path.
 */
export const CHECK_ARG = /^[A-Za-z0-9._:=@+,-]+$/;

/**
 * What any program may be asked: its version as a flag. Not `-v` or `-V`, which are verbose for some (`pytest -v` runs
 * the tests), and never nothing, which runs some (`make`, `yarn`).
 */
const VERSION_FLAGS = new Set(["--version", "-version"]);
/** Programs whose `version` subcommand only reports (`make version` runs a target, so it isn't open to all). */
const VERSION_SUBCOMMAND = new Set(["go", "docker", "deno", "helm", "kubectl", "terraform", "dotnet", "npm"]);
/** Package managers whose `config get <name>` only reads a setting. */
const CONFIG_GET = new Set(["npm", "pnpm", "yarn", "bun"]);
/** A setting's name, as `config get` takes it. */
const SETTING = /^[A-Za-z0-9._:@-]+$/;

/**
 * Why a check could do more than ask a tool about itself, or null when it can't (ADR 0021). An allowlist by program and
 * arguments: `<program> --version` (or `-version`), `<program> version` for the few whose subcommand only reports, and
 * `<package manager> config get <name>`. Nothing else, so a check doesn't run a target, a script, the tests or an
 * install. The agent's proposals and the user's checks are held to it alike, on the board and again on the machine.
 */
export function checkRefusal(program: string, args: readonly string[]): string | null {
  const name = program.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (args.length === 1 && VERSION_FLAGS.has(args[0]!)) return null;
  if (args.length === 1 && args[0] === "version" && VERSION_SUBCOMMAND.has(name)) return null;
  if (
    args.length === 3 &&
    args[0] === "config" &&
    args[1] === "get" &&
    CONFIG_GET.has(name) &&
    SETTING.test(args[2]!)
  ) {
    return null;
  }
  return "can only ask a tool for its version (--version) or a package manager for a setting (config get <name>)";
}

const refuseRunning = (check: { program: string; args: string[] }, ctx: z.RefinementCtx) => {
  const refusal = checkRefusal(check.program, check.args);
  if (refusal) ctx.addIssue({ code: "custom", path: ["args"], message: refusal });
};

const isRegex = (source: string): boolean => {
  try {
    return new RegExp(source) instanceof RegExp;
  } catch {
    return false;
  }
};

/** What a check's run must show to pass. Every part given must hold. */
export const CheckExpect = z.object({
  /** The exit code it must end with; 0 for most. */
  exitCode: z.number().int().min(0).max(255),
  /** A regular expression what it printed must match (the start of stdout, else the end of stdout and stderr); null for none. */
  stdoutMatches: z.string().min(1).max(200).refine(isRegex, "isn't a regular expression").nullable(),
  /** The lowest version the first `x.y.z` it printed may be (on stdout, else stderr: `java -version`); null for none. */
  minVersion: z
    .string()
    .regex(/^\d+(?:\.\d+){0,2}$/, "is a version like 24 or 11.2")
    .nullable(),
});
export type CheckExpect = z.infer<typeof CheckExpect>;

const CheckFieldsShape = z.object({
  /** What it checks, in a few words: "pnpm 11", "Node 24 or later". */
  label: z.string().trim().min(1).max(80),
  program: z.string().regex(CHECK_PROGRAM, "is a program's name, found on the PATH (no folder, no spaces)").max(64),
  args: z
    .array(z.string().regex(CHECK_ARG, "is a plain argument: letters, digits and . _ : = @ + , -").max(100))
    .max(8),
  expect: CheckExpect,
  /** How to fix it when it fails, for the user to copy and run themselves; the board never runs it. */
  fix: z.string().trim().max(300).nullable(),
});

/** What a check is, as the agent proposes it and the user edits it. */
export const ProjectCheckFields = CheckFieldsShape.superRefine(refuseRunning);
export type ProjectCheckFields = z.infer<typeof ProjectCheckFields>;

export const ProjectCheck = CheckFieldsShape.extend({
  id: z.string().min(1).max(40),
  /** A draft (the agent's, not yet accepted) never runs. */
  accepted: z.boolean(),
}).superRefine(refuseRunning);
export type ProjectCheck = z.infer<typeof ProjectCheck>;

/**
 * A verify step the agent proposing checks suggests from the repository's scripts and CI, for the user to commit at
 * `verifyFilePath()` themselves: nothing of the product's writes it into the repository.
 */
export const SuggestedVerify = RepoVerifyStep.extend({
  /** Why this command, in a sentence: "CI runs `pnpm check` on every pull request". */
  why: z.string().trim().min(1).max(300),
});
export type SuggestedVerify = z.infer<typeof SuggestedVerify>;

/** The verify file the repository already has, as a machine read it from its checkout. */
export const FoundVerifyFile = z.object({
  /** `verifyFilePath()`, as it was when it was read. */
  path: z.string().max(VERIFY_PATH_MAX),
  /** Null when the file isn't a verify step, which then fails as one. */
  step: RepoVerifyStep.nullable(),
  /** Why it isn't one; null when it is. */
  error: z.string().max(VERIFY_ERROR_MAX).nullable(),
});
export type FoundVerifyFile = z.infer<typeof FoundVerifyFile>;

/** The machine whose checkout an agent read for a checklist. */
export const ChecklistMachine = z.object({ machineId: z.string(), name: z.string() });
export type ChecklistMachine = z.infer<typeof ChecklistMachine>;

/**
 * The verify step as Review PRs last ran it on a merged branch (docs/guide/sail.md#review-prs): where, on which PR's
 * branch, and how it went. The newest of any PR of the project.
 */
export const LastVerifyRun = z.object({
  at: z.string(),
  machine: ChecklistMachine,
  /** The PR's branch, at the head that merged its base branch in. */
  branch: z.string(),
  pr: z.number().int().positive(),
  run: VerifyRun,
});
export type LastVerifyRun = z.infer<typeof LastVerifyRun>;

/** A project's checklist, stored on the project. */
export const ProjectChecklist = z.object({
  /** Off: no check runs, and machine cards show none of the project's. */
  enabled: z.boolean(),
  checks: z.array(ProjectCheck).max(PROJECT_CHECKS_MAX),
  /** When an agent last proposed checks; null when none ever did. */
  generatedAt: z.string().nullable(),
  /** The stack the agent read (stackFingerprint), to tell when it has changed since; null when none did. */
  fingerprint: z.string().nullable(),
  /** The machine whose checkout it read; null when none did. A list stored before machines proposed has none. */
  proposedOn: ChecklistMachine.nullable().default(null),
  /** The verify step the agent suggested, when the repository had none; null otherwise. */
  suggestedVerify: SuggestedVerify.nullable().default(null),
  /** The repository's own verify file, when the machine found one; null when it has none. */
  verifyFile: FoundVerifyFile.nullable().default(null),
  /** The verify step's last run on a merged branch; null before Review PRs checked a base merge. */
  lastVerify: LastVerifyRun.nullable().default(null),
});
export type ProjectChecklist = z.infer<typeof ProjectChecklist>;

/** Where a proposal came from, as `proposeChecks` keeps it with the list. */
export type ChecklistSource = Pick<ProjectChecklist, "fingerprint"> &
  Partial<Pick<ProjectChecklist, "proposedOn" | "suggestedVerify" | "verifyFile">>;

/**
 * A stored checklist read back: a check that no longer keeps the rules (a version from before they were tightened) is
 * left out, the rest kept, so one stale check doesn't lose the list and with it the user's accepted checks. Null when
 * there is none, or it isn't a checklist at all.
 */
export function readChecklist(raw: unknown): ProjectChecklist | null {
  const shell = ProjectChecklist.extend({ checks: z.array(z.unknown()) }).safeParse(raw);
  if (!shell.success) return null;
  const checks = shell.data.checks.flatMap((c) => {
    const check = ProjectCheck.safeParse(c);
    return check.success ? [check.data] : [];
  });
  return { ...shell.data, checks: checks.slice(0, PROJECT_CHECKS_MAX) };
}

/** `PUT /api/projects/:id/checklist`: the user's edit of the whole list. A check without an id is a new one. */
export const SetProjectChecklistInput = z.object({
  enabled: z.boolean(),
  checks: z
    .array(
      CheckFieldsShape.extend({ id: z.string().min(1).max(40).optional(), accepted: z.boolean() }).superRefine(
        refuseRunning,
      ),
    )
    .max(PROJECT_CHECKS_MAX),
});
export type SetProjectChecklistInput = z.infer<typeof SetProjectChecklistInput>;

/** A check as somebody writes it by hand: what most have is filled in, and it is accepted unless they say otherwise. */
export const WrittenProjectCheck = CheckFieldsShape.extend({
  id: z.string().min(1).max(40).optional(),
  args: CheckFieldsShape.shape.args.default([]),
  expect: z
    .object({
      exitCode: CheckExpect.shape.exitCode.default(0),
      stdoutMatches: CheckExpect.shape.stdoutMatches.default(null),
      minVersion: CheckExpect.shape.minVersion.default(null),
    })
    .default({ exitCode: 0, stdoutMatches: null, minVersion: null }),
  fix: CheckFieldsShape.shape.fix.default(null),
  accepted: z.boolean().default(true),
}).superRefine(refuseRunning);

/** The command line a check runs, as the user reads it. Nothing runs it as one: the program gets its arguments. */
export const checkCommand = (check: Pick<ProjectCheckFields, "program" | "args">): string =>
  [check.program, ...check.args].join(" ");

/** Checks that run the same program with the same arguments are one check. */
export const sameCheck = (
  a: Pick<ProjectCheckFields, "program" | "args">,
  b: Pick<ProjectCheckFields, "program" | "args">,
) => checkCommand(a) === checkCommand(b);

// --- On the machine ---

/**
 * One accepted check as a machine is sent it to run: its id and command line, no more. The machine holds every check to
 * the same rules again, so a board's token alone can't send it anything else.
 */
export const CheckToRun = z
  .object({
    id: z.string().min(1).max(40),
    program: CheckFieldsShape.shape.program,
    args: CheckFieldsShape.shape.args,
  })
  .superRefine(refuseRunning);
export type CheckToRun = z.infer<typeof CheckToRun>;

/**
 * `project.checks`: runs a project's accepted checks in its checkout on the machine, one after another, each found
 * on a login shell's PATH and run without a shell, with corepack kept from downloading. The machine answers what
 * each run showed; the board judges it against the check (evaluateCheck).
 */
export const PROJECT_CHECKS_OPERATION = defineMachineOperation({
  id: "project.checks",
  scopes: ["project"],
  args: z.object({
    checks: z.array(CheckToRun).min(1).max(PROJECT_CHECKS_MAX),
  }),
  // Every check at its longest, and time to find the PATH.
  timeoutMs: PROJECT_CHECKS_MAX * PROJECT_CHECK_TIMEOUT_MS + 30_000,
});

/** What one check's run showed on the machine. */
export const ObservedCheck = z.object({
  id: z.string(),
  /** The program was found on the PATH. */
  found: z.boolean(),
  /** Null when it didn't end by itself (stopped at its timeout) or wasn't run. */
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  /** The start of its stdout, with secrets taken out. */
  stdout: z.string(),
  /** The end of what it printed, stderr included, for a failure's reason. */
  output: z.string(),
});
export type ObservedCheck = z.infer<typeof ObservedCheck>;

/** `project.checks`'s result. */
export const ProjectChecksResult = z.object({
  results: z.array(ObservedCheck),
  /** The stack in the checkout there (stackFingerprint), to tell when the checklist may be out of date. */
  fingerprint: z.string().nullable(),
});
export type ProjectChecksResult = z.infer<typeof ProjectChecksResult>;

/** How long a checklist proposal may take on a machine: the agent's four minutes, and time to start it. */
const PROJECT_CHECKLIST_TIMEOUT_MS = 6 * 60_000;

/**
 * `project.checklist`: an agent reads the project's checkout on the machine and proposes checks, read-only and under
 * the untrusted lockdown, with the prompt, provider, model and budget Cortex chose. The machine answers what the agent
 * returned, unjudged (Cortex holds every row to the rules), with the stack it read and what the run used.
 */
export const PROJECT_CHECKLIST_OPERATION = defineMachineOperation({
  id: "project.checklist",
  agent: true,
  scopes: ["project"],
  args: z.object({
    provider: AgentHarness,
    /** As `--model` takes it; null keeps the CLI's default. */
    model: z.string().nullable(),
    effort: CliEffort.nullable(),
    budgetUsd: z.number().positive(),
    /** The whole prompt, written on Cortex. */
    prompt: z.string().min(1),
  }),
  timeoutMs: PROJECT_CHECKLIST_TIMEOUT_MS,
});

/** `project.checklist`'s result. */
export const ChecklistProposal = z.object({
  /** The agent's rows as it wrote them; Cortex reads each against the rules for a check. */
  checks: z.array(z.unknown()),
  /** The stack in the checkout, taken before the agent read it; null when the folder wasn't there. */
  fingerprint: z.string().nullable(),
  usage: z.array(z.object({ model: z.string().nullable(), tokens: TokenUsage })),
  /** Null when the CLI reports none. */
  costUsd: z.number().nullable(),
  /** The agent's suggestion, when the repository has no verify file and it had one that keeps the rules. */
  suggestedVerify: SuggestedVerify.nullable(),
  /** The repository's own verify file, when it has one: then nothing is suggested. */
  verifyFile: FoundVerifyFile.nullable(),
});
export type ChecklistProposal = z.infer<typeof ChecklistProposal>;

// --- Judging a run ---

/** The first `x.y.z` (or `x.y`, or `x`) in some text, as numbers. */
export function firstVersion(text: string): number[] | null {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  if (!match) return null;
  return match.slice(1).flatMap((part) => (part === undefined ? [] : [Number(part)]));
}

/** Whether `found` is at least `min`, part by part; a part either leaves out counts as 0. */
export function versionAtLeast(found: readonly number[], min: string): boolean {
  const want = min.split(".").map(Number);
  for (let i = 0; i < Math.max(found.length, want.length); i++) {
    const a = found[i] ?? 0;
    const b = want[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/** The last line of something printed, trimmed, for a reason; null when it printed nothing. */
const lastLine = (text: string): string | null =>
  text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .findLast(Boolean)
    ?.slice(0, 200) ?? null;

const firstLine = (text: string): string =>
  text
    .trim()
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()
    .slice(0, 120) ?? "";

export interface CheckVerdict {
  state: ProjectCheckState;
  /** Why, in a sentence; null when it passed. */
  detail: string | null;
}

/** Judges what a check's run showed against the check. */
export function evaluateCheck(
  check: Pick<ProjectCheck, "program" | "args" | "expect">,
  observed: ObservedCheck,
  machineName: string,
): CheckVerdict {
  const command = checkCommand(check);
  if (!observed.found) {
    return { state: "missing", detail: `\`${check.program}\` isn't on the PATH of a login shell on ${machineName}.` };
  }
  if (observed.timedOut || observed.exitCode === null) {
    return {
      state: "unknown",
      detail: `\`${command}\` didn't answer within ${PROJECT_CHECK_TIMEOUT_MS / 1000} seconds.`,
    };
  }
  if (observed.exitCode !== check.expect.exitCode) {
    const why = lastLine(observed.output);
    return {
      state: "failing",
      detail: `\`${command}\` exited ${observed.exitCode}${why ? `: ${why}` : "."}`,
    };
  }
  // Some tools report on stderr (`java -version`, Python 2's `--version`): what it printed there counts when stdout
  // doesn't say. `output` is the end of both, interleaved.
  const stdout = observed.stdout.slice(0, PROJECT_CHECK_STDOUT_MAX);
  const printed = firstLine(stdout) || firstLine(observed.output);
  if (check.expect.minVersion) {
    const version = firstVersion(stdout) ?? firstVersion(observed.output);
    if (!version) {
      return { state: "failing", detail: `\`${command}\` printed no version${printed ? ` (${printed})` : ""}.` };
    }
    if (!versionAtLeast(version, check.expect.minVersion)) {
      return {
        state: "failing",
        detail: `\`${command}\` printed ${version.join(".")}; this project needs ${check.expect.minVersion} or later.`,
      };
    }
  }
  if (check.expect.stdoutMatches) {
    let matches = false;
    try {
      const pattern = new RegExp(check.expect.stdoutMatches);
      matches = pattern.test(stdout) || pattern.test(observed.output);
    } catch {
      return { state: "unknown", detail: `/${check.expect.stdoutMatches}/ isn't a regular expression.` };
    }
    if (!matches) {
      return {
        state: "failing",
        detail: `\`${command}\` printed ${printed ? `"${printed}"` : "nothing"}, which doesn't match /${check.expect.stdoutMatches}/.`,
      };
    }
  }
  return { state: "ok", detail: null };
}

// --- The board's API ---

/** One accepted check as it stands on one machine. */
export const ProjectCheckRow = z.object({
  id: z.string(),
  label: z.string(),
  /** checkCommand's. */
  command: z.string(),
  state: ProjectCheckState,
  detail: z.string().nullable(),
  /** Text to copy, shown only when the check doesn't pass. */
  fix: z.string().nullable(),
});
export type ProjectCheckRow = z.infer<typeof ProjectCheckRow>;

/** A project's checks on one machine, as last run there. Kept in memory on the board. */
export const MachineProjectChecks = z.object({
  /** One row per accepted check, in the checklist's order. */
  rows: z.array(ProjectCheckRow),
  /** When they last ran there; null before the first run since the board started. */
  checkedAt: z.string().nullable(),
  running: z.boolean(),
  /** Why the last run couldn't be made (an older runner, the machine away); null when it was. */
  error: z.string().nullable(),
});
export type MachineProjectChecks = z.infer<typeof MachineProjectChecks>;

/** The agent reading the repository for a checklist. */
export const ChecklistGeneration = z.object({
  state: z.enum(["idle", "running", "failed"]),
  /** The machine whose checkout it reads, or last read; null before it first ran since Cortex started. */
  machine: z.string().nullable(),
  /** Why it failed, in a sentence; null otherwise. */
  error: z.string().nullable(),
  /** How many of the checks it proposed broke the rules and were dropped, the last time it ran. */
  dropped: z.number().int().nonnegative(),
  /** How many more it proposed than a proposal keeps or the list had room for, the last time it ran. */
  capped: z.number().int().nonnegative(),
});
export type ChecklistGeneration = z.infer<typeof ChecklistGeneration>;

/** `GET /api/projects/:id/checklist`. */
export const ProjectChecklistView = z.object({
  projectId: z.string(),
  /** Null until an agent proposed checks or the user added one. */
  checklist: ProjectChecklist.nullable(),
  generation: ChecklistGeneration,
  /**
   * The lockfiles, version files or CI workflows in a machine's checkout changed since the checklist was made (the
   * fingerprint `project.checks` last reported there differs): it may be out of date. It is never made again by itself.
   */
  stale: z.boolean(),
  /** Each machine the project is set up on, with its last results; none while the checklist is off or empty. */
  machines: z.array(z.object({ machineId: z.string(), name: z.string(), checks: MachineProjectChecks })),
});
export type ProjectChecklistView = z.infer<typeof ProjectChecklistView>;

// --- Changing a checklist ---

/**
 * The user's edit applied to what is stored: their list, in their order, each new check given an id; when the agent
 * last proposed checks, and from what, is kept.
 */
export function editChecklist(
  current: ProjectChecklist | null,
  input: SetProjectChecklistInput,
  newId: () => string,
): ProjectChecklist {
  const ids = new Set<string>();
  const checks = input.checks.map((check): ProjectCheck => {
    // An id given twice (a copied row) would make two checks one on every machine.
    const id = check.id && !ids.has(check.id) ? check.id : newId();
    ids.add(id);
    return { ...check, id };
  });
  return {
    enabled: input.enabled,
    checks,
    generatedAt: current?.generatedAt ?? null,
    fingerprint: current?.fingerprint ?? null,
    proposedOn: current?.proposedOn ?? null,
    suggestedVerify: current?.suggestedVerify ?? null,
    verifyFile: current?.verifyFile ?? null,
    lastVerify: current?.lastVerify ?? null,
  };
}

/**
 * What the agent proposed, added as drafts: the user's accepted checks stay as they are, the drafts from before go,
 * and a proposal that repeats an accepted check is left out. Where it came from replaces what the last one said. A first checklist starts on. `capped` counts the
 * proposals left out because the list was full.
 */
export function proposeChecks(
  current: ProjectChecklist | null,
  proposed: readonly ProjectCheckFields[],
  at: string,
  source: ChecklistSource,
  newId: () => string,
): { checklist: ProjectChecklist; capped: number } {
  const accepted = (current?.checks ?? []).filter((c) => c.accepted);
  const drafts: ProjectCheck[] = [];
  for (const check of proposed) {
    if ([...accepted, ...drafts].some((c) => sameCheck(c, check))) continue;
    drafts.push({ ...check, id: newId(), accepted: false });
  }
  const room = Math.max(0, PROJECT_CHECKS_MAX - accepted.length);
  return {
    checklist: {
      enabled: current?.enabled ?? true,
      checks: [...accepted, ...drafts.slice(0, room)],
      generatedAt: at,
      fingerprint: source.fingerprint,
      proposedOn: source.proposedOn ?? null,
      suggestedVerify: source.suggestedVerify ?? null,
      verifyFile: source.verifyFile ?? null,
      lastVerify: current?.lastVerify ?? null,
    },
    capped: Math.max(0, drafts.length - room),
  };
}

/**
 * The checklist with the verify step's last run on a merged branch; a project with none yet gets an empty one, which
 * `listedChecklist` still reads as none.
 */
export const withLastVerify = (current: ProjectChecklist | null, lastVerify: LastVerifyRun): ProjectChecklist => ({
  ...(current ?? {
    enabled: true,
    checks: [],
    generatedAt: null,
    fingerprint: null,
    proposedOn: null,
    suggestedVerify: null,
    verifyFile: null,
  }),
  lastVerify,
});

/**
 * The checklist when it was proposed or edited; null while it only holds the verify step's last run, which a base
 * merge's check keeps on a project with no checklist yet. That is no list: the first proposal still goes out, and the
 * section offers one.
 */
export const listedChecklist = (checklist: ProjectChecklist | null | undefined): ProjectChecklist | null =>
  checklist && (checklist.checks.length > 0 || checklist.generatedAt !== null) ? checklist : null;

/** The checks that run: accepted ones, and none while the checklist is off. */
export const runnableChecks = (checklist: ProjectChecklist | null | undefined): ProjectCheck[] =>
  checklist?.enabled ? checklist.checks.filter((c) => c.accepted) : [];
