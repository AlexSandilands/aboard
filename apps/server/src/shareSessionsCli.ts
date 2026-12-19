import { existsSync } from "node:fs";
import { SERVER_LAUNCHER_NAME, shareSessionsCommand } from "@repo/contracts";
import { loadConfig, type Config } from "./config.ts";
import { createContext } from "./context.ts";
import { createSessionSharingFile } from "./integrations/fleet/sessionSharing.ts";
import { messageOf } from "./integrations/util.ts";

// `<id>-server share-sessions on|off`: the machine's own Share session history switch
// (docs/features/fleet.md#sessions-usage-and-transcripts). Only its owner, logged in on it, can set it: it writes a file
// in the runner's data dir, which the running runner reads at every ask, so it works whether or not the runner runs and
// nothing Cortex sends can switch it back.

export const SHARE_SESSIONS_USAGE = `Usage:
  ${SERVER_LAUNCHER_NAME} share-sessions on       let agents on other machines and the board read the transcripts of this
                                      machine's agent sessions, while the board's switch for it is on too
  ${SERVER_LAUNCHER_NAME} share-sessions off      keep them on this machine, whatever the board's switch says
  ${SERVER_LAUNCHER_NAME} share-sessions [status] this machine's switch, and the board's as it last sent it`;

export interface ShareSessionsDeps {
  config: Config;
  out: (line: string) => void;
}

const onOff = (on: boolean): string => (on ? "on" : "off");

/** What the board last sent of its own switch for this machine; null when the runner has no store here yet. */
function boardSwitch(config: Config): boolean | null {
  if (!existsSync(config.dbPath)) return null;
  const ctx = createContext({ ...config, pollers: false });
  try {
    return ctx.services.workingCopies.sessionsShared();
  } finally {
    ctx.db.close();
  }
}

function status({ config, out }: ShareSessionsDeps, machine: boolean): void {
  out(`This machine: ${onOff(machine)}. Only its owner sets it, here, with \`${shareSessionsCommand(!machine)}\`.`);
  let board: boolean | null;
  try {
    board = boardSwitch(config);
  } catch (error) {
    out(`The board: can't be told (${messageOf(error)}).`);
    return;
  }
  if (board === null) out("The board: hasn't sent its switch for this machine yet.");
  else out(`The board: ${onOff(board)}, as it last sent it (under Fleet in its Settings).`);
  out(
    machine && board !== false
      ? "Its sessions' transcripts can be read from elsewhere."
      : "Its sessions' transcripts aren't read from elsewhere: that takes both switches on.",
  );
}

/** Runs a `share-sessions` command on the runner's data dir and returns the exit code. */
export function runShareSessionsCommand(args: string[], deps: ShareSessionsDeps = defaultDeps()): number {
  const [what = "status", ...rest] = args;
  if (rest.length > 0 || !["on", "off", "status"].includes(what)) {
    deps.out(SHARE_SESSIONS_USAGE);
    return 2;
  }
  const file = createSessionSharingFile(deps.config.homeDir, { warn: deps.out });
  if (what !== "status") {
    const on = what === "on";
    file.write(on);
    deps.out(
      on
        ? "Share session history is on on this machine from now on."
        : "Share session history is off on this machine from now on: nothing elsewhere reads its sessions' transcripts.",
    );
  }
  status(deps, file.read());
  return 0;
}

const defaultDeps = (): ShareSessionsDeps => ({
  config: loadConfig(process.env, ["--runner"]),
  out: (line) => console.log(line),
});
