import {
  isLoopbackAddress,
  parseCortexAddress,
  type DesktopFollowResult,
  type DesktopServerChoice,
} from "@repo/contracts";
import type { DesktopSetup } from "./localServer.logic.ts";
import type { ThisComputerQuestion } from "./thisComputer.ts";

// Switch this app to it (docs/features/desktop.md#switching-from-a-page): a page of a Cortex elsewhere says the server
// moved, and to where. The address comes from a page and also decides which Cortex this computer runs tasks for, so the
// app asks the user in a dialog of its own before it leaves the one it shows.

export interface MoveFollowerDeps {
  /** False in a development shell, which stays on the Cortex it attaches to. */
  canChoose: boolean;
  setup: () => DesktopSetup | null;
  /** The Cortex the app shows, as an origin. */
  cortexUrl: () => string | null;
  /** Why this address can't be chosen while this computer runs a server in the background (`ownServerProblem`), or null. */
  ownServerProblem: (to: string) => string | null;
  /** Another choice of where the server runs is under way. */
  choosing: () => boolean;
  /** Shows the question in a native dialog; true when the user goes ahead. */
  ask: (question: ThisComputerQuestion) => Promise<boolean>;
  /** Runs it as the one choice of where the server runs, dropping any other meanwhile. */
  exclusively: (work: () => Promise<void>) => Promise<void>;
  /** Checks the address and switches to it. Resolves to why it didn't, or null. */
  follow: (url: string) => Promise<string | null>;
}

/** The dialog's words: only the two addresses are from outside the app, and each is a bare origin. */
export function followQuestion(from: string, to: string): ThisComputerQuestion {
  return {
    message: `Switch this app to ${new URL(to).host}?`,
    detail:
      `The app leaves the server at ${from} and shows the one at ${to}, where you sign in again. ` +
      `This computer then runs tasks for that server.\n\nOnly go on if you know this address.`,
    confirm: "Switch",
  };
}

export function createMoveFollower(deps: MoveFollowerDeps) {
  const offered = (): DesktopServerChoice => ({
    canChoose: deps.canChoose,
    canFollow: deps.canChoose && deps.setup() === "elsewhere",
  });

  async function follow(address: unknown): Promise<DesktopFollowResult> {
    const failed = (error: string): DesktopFollowResult => ({ outcome: "failed", error });
    const from = deps.cortexUrl();
    if (!offered().canFollow || !from) return failed("This app can't switch to another server from here.");
    const parsed = parseCortexAddress(typeof address === "string" ? address : "");
    if ("error" in parsed) return failed(parsed.error);
    const to = parsed.url;
    if (to === from) return failed("This app shows that server already.");
    // Another server on every computer: this page's is on the computer the server runs on, which the app can't tell.
    if (isLoopbackAddress(to)) {
      return failed(
        "That address works only on the computer the server runs on. There, choose Where the server runs… in the tray menu (the menu bar on a Mac), then This computer.",
      );
    }
    const own = deps.ownServerProblem(to);
    if (own) return failed(own);
    if (deps.choosing()) return failed("The app is switching already, or its dialog is waiting for your answer.");
    let result: DesktopFollowResult = { outcome: "declined" };
    try {
      await deps.exclusively(async () => {
        if (!(await deps.ask(followQuestion(from, to)))) return;
        const problem = await deps.follow(to);
        result = problem === null ? { outcome: "switched" } : failed(problem);
      });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
    return result;
  }

  return { offered, follow };
}
