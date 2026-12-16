import type { DesktopThisComputer, DesktopUseThisComputerResult } from "@repo/contracts";

// Use this computer (docs/features/desktop.md#use-this-computer): a Cortex page makes a join code (ADR 0031) and hands it
// to the app, which asks the user in a dialog of its own and joins this computer's runner to that Cortex. The page never
// reaches this computer's runner: the app makes the request, and joins only the Cortex address it keeps, whatever the
// page says.

/** What the dialog says. `confirm` is the label of the button that goes ahead. */
export interface ThisComputerQuestion {
  message: string;
  detail: string;
  confirm: string;
}

/** This computer's runner: the app's own, or the service's (ownRunner.ts). It answers for itself and joins with `connect`. */
export interface RunnerBackend {
  read(): Promise<DesktopThisComputer>;
  join(cortexUrl: string, code: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface ThisComputerDeps {
  /** This computer's runner; null while the app runs a board server of its own, which has none. */
  backend: () => RunnerBackend | null;
  /** The Cortex address the app keeps, as an origin. */
  cortexUrl: () => string | null;
  /** Shows the question in a native dialog; true when the user goes ahead. */
  ask: (question: ThisComputerQuestion) => Promise<boolean>;
}

/** A join code is eight characters with a dash; anything much longer isn't one, and isn't sent. */
const MAX_CODE = 40;

const stopped = (error: string): DesktopThisComputer => ({
  status: "stopped",
  instanceId: null,
  name: null,
  board: null,
  notConnected: null,
  error,
});

/** A board server runs no tasks for Cortex: its boards go into Cortex first, and then this computer runs a runner. */
export const BOARD_HAS_NO_RUNNER =
  "This computer runs a board server, which can't run tasks for Cortex: move its boards into Cortex first, under " +
  "Settings › Boards › Migrate into Cortex.";

/** The dialog's words, naming the Cortex by its address: the page can't put anything of its own in them. */
export function joinQuestion(cortexUrl: string, computer: DesktopThisComputer): ThisComputerQuestion {
  const host = new URL(cortexUrl).host;
  return {
    message: `Let ${host} run tasks on this computer?`,
    detail:
      `This computer's runner${computer.name ? ` (${computer.name})` : ""} joins the Cortex at ${cortexUrl}. Agents ` +
      `it starts there will work in folders on this computer, as you, with your logins.\n\nTo stop, remove the machine on Cortex.`,
    confirm: "Use this computer",
  };
}

export function createThisComputer(deps: ThisComputerDeps) {
  // One question at a time: a page that asks again while the dialog is open gets no second one.
  let asking = false;

  async function read(): Promise<DesktopThisComputer> {
    return (await deps.backend()?.read()) ?? stopped(BOARD_HAS_NO_RUNNER);
  }

  async function use(code: unknown): Promise<DesktopUseThisComputerResult> {
    const cortexUrl = deps.cortexUrl();
    if (!cortexUrl) return { outcome: "failed", error: "The app has no Cortex address." };
    if (typeof code !== "string" || !code.trim() || code.length > MAX_CODE) {
      return { outcome: "failed", error: "That isn't a join code." };
    }
    if (asking) return { outcome: "failed", error: "The app is asking already: answer its dialog." };
    asking = true;
    try {
      const own = deps.backend();
      if (!own) return { outcome: "failed", error: BOARD_HAS_NO_RUNNER };
      const computer = await own.read();
      if (computer.status === "stopped") return { outcome: "failed", error: computer.error ?? "Not running." };
      if (computer.board) {
        return {
          outcome: "failed",
          error: `This computer already runs tasks for ${computer.board.name}, and a machine serves one board.`,
        };
      }
      if (!(await deps.ask(joinQuestion(cortexUrl, computer)))) return { outcome: "declined" };
      const joined = await own.join(cortexUrl, code.trim());
      return joined.ok ? { outcome: "joined", computer: await own.read() } : { outcome: "failed", error: joined.error };
    } finally {
      asking = false;
    }
  }

  return { read, use };
}
