import type { UpdateSettingsInput } from "@repo/contracts";

// What only a device that can manage Cortex may do (ADR 0051): the Server group of Settings, and Sail's automations and
// limits. The guard asks here at each request, so a new path under one of these is closed until it is opened by name;
// `publicGuard.test.ts` lists every route that writes by who may use it. The pages that need no credential check for
// themselves: adding a passkey, connecting an app and moving a server here (http/routes).

/** Closed whatever the method: reading them shows who holds a credential, or hands out boards, deleted ones too. */
const CLOSED =
  /^\/api\/(?:devices|passkeys|server-moves|old-boards|board-files|backup|cortex-update|fleet\/join-codes)(?:\/|$)/;

/** Closed to a request that changes something. */
const CLOSED_WRITES = [
  // Moving a project, or tasks, to another board is changing boards, and can make one.
  /^\/api\/(?:boards|project-moves|task-moves|sail|recurring|fleet)(?:\/|$)/,
  // The owner's yes to a command that waits for one (ADR 0061).
  /^\/api\/commands\/[^/]+\/answer$/,
  // A rule makes tasks by itself, which Sail may start.
  /^\/api\/projects\/[^/]+\/recurring$/,
];

/** Under those, what stays open to the owner on every device: a task's own actions, and what a project or provider needs. */
const OPEN_WRITES = [
  // An automation Sail paused by itself, too: resuming it changes no setting.
  /^\/api\/sail\/(?:pause|resume|auto-pauses\/resume)$/,
  // Whether a task gets another go is the task's, as starting an agent on it is.
  /^\/api\/sail\/runs\/[^/]+\/(?:retry|dismiss)$/,
  // Settings › Projects: its folder on a machine, and the checks there.
  /^\/api\/fleet\/[^/]+\/(?:projects\/.+|check|readiness|project-checks)$/,
  // Settings › Providers: where a CLI is, its access to the board, and T3 Code's sign-in.
  /^\/api\/fleet\/(?:providers\/rescan|[^/]+\/(?:cli-path|providers\/[^/]+\/board|t3\/connect))$/,
];

/**
 * Closed to a browser that can't manage Cortex, but not to an agent: what a recurring rule makes waits for the owner's
 * approval (cortex.md#what-only-the-owner-changes).
 */
const AGENTS_WRITES = [/^\/api\/recurring\/[^/]+$/, /^\/api\/projects\/[^/]+\/recurring$/];

const some = (patterns: readonly RegExp[], path: string) => patterns.some((pattern) => pattern.test(path));

/** Whether `path` takes a device that can manage Cortex. */
export const needsManage = (path: string, { reading, program }: { reading: boolean; program: boolean }): boolean => {
  if (CLOSED.test(path)) return true;
  if (reading || !some(CLOSED_WRITES, path) || some(OPEN_WRITES, path)) return false;
  return !(program && some(AGENTS_WRITES, path));
};

/**
 * The settings on the Server pages, and what the setup guide keeps, which shows only on such a device. The rest of
 * `PATCH /api/settings` is the app's, projects', tasks' and agents'.
 */
export const MANAGED_SETTINGS = [
  "timeZone",
  "machineName",
  "checkForUpdates",
  "setupGuide",
] as const satisfies ReadonlyArray<keyof UpdateSettingsInput>;

export const changesManaged = (input: UpdateSettingsInput): boolean =>
  MANAGED_SETTINGS.some((key) => input[key] !== undefined);

/** What a browser that can't is told. Its Settings has the button that asks. */
export const CANT_MANAGE =
  "This device can't manage Cortex. Ask for it in Settings, or allow it on a device that can manage Cortex";
