import type { CortexUpdate } from "@repo/contracts";
import type { BoardScope } from "../boards/types.ts";
import { checkDemoUpdate, startDemoUpdate } from "../dev/cortexUpdateDemo.ts";
import { AppError } from "../errors.ts";
import type { ReleaseCheck } from "../integrations/updateCheck.ts";

// What the settings page and the command line both ask of Cortex's updates (docs/features/cortex.md#new-versions).

type Server = Pick<BoardScope, "updates" | "updater">;

const NONE = "This server doesn't look for new versions";

const NO_ANSWER = "GitHub didn't answer. Try again in a minute.";

const whole = (server: Server, check: ReleaseCheck | CortexUpdate): CortexUpdate => {
  const updater = server.updater();
  return {
    updatesItself: updater?.available ?? false,
    progress: updater?.progress() ?? null,
    outcome: updater?.outcome() ?? null,
    ...check,
  };
};

/** The running version, whether a newer one is out, and how an update is doing. Waits for an answer that is on its way. */
export async function cortexUpdate(server: Server, { insiders }: { insiders: boolean }): Promise<CortexUpdate> {
  const updates = server.updates();
  if (!updates) throw new AppError("NOT_FOUND", NONE);
  await updates.settled();
  return whole(server, updates.state({ insiders }));
}

/** The same, once GitHub has been asked now. Throws when it didn't answer: what it said before is still what is known. */
export async function checkCortexUpdate(server: Server, by: { insiders: boolean }): Promise<CortexUpdate> {
  const updates = server.updates();
  if (!updates) throw new AppError("NOT_FOUND", NONE);
  const example = updates.example();
  const checked = example && checkDemoUpdate(example, Date.now());
  if (checked) updates.demo(checked);
  else if (example || !(await updates.askNow())) throw new AppError("CONFLICT", NO_ANSWER);
  return cortexUpdate(server, by);
}

/** Starts updating to `version`, which has to be one GitHub's list has: its files are downloaded and run. */
export function startCortexUpdate(server: Server, version: string): CortexUpdate {
  const updates = server.updates();
  const updater = server.updater();
  if (!updates || !updater) throw new AppError("NOT_FOUND", NONE);
  const offered = [false, true]
    .map((insiders) => updates.state({ insiders }))
    .find((s) => s.release?.version === version);
  if (!offered) throw new AppError("CONFLICT", `Version ${version} isn't offered any more. Look at the page again.`);
  const example = updates.example();
  if (example) updates.demo(startDemoUpdate(example, version));
  else updater.begin(version);
  return whole(server, example ? updates.state() : offered);
}
