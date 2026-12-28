// What the server and the release's launcher (scripts/tarball.ts), a shell script, agree on for a new version on trial
// (ADR 0057). A release reads what another one wrote, so none of it can change. Imports nothing: the build script reads it too.

/** In the install's folder: the old release's folder, the new one's, and a line for each start of the new one. */
export const TRIAL_FILE = "update/trial";
/** The line the launcher adds. */
export const TRIAL_START = "start";
/** After this many starts that decided nothing, the launcher runs the old release instead. */
export const TRIAL_STARTS = 3;

/** What the service exits with to be started again: a failure, as neither systemd nor launchd starts it after a 0. */
export const RESTART_EXIT_CODE = 75;
