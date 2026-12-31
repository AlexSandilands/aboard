import type { CommandRun, DesktopNotification } from "@repo/contracts";

// The commands that wait for the owner's yes (docs/features/cli.md#the-yes, ADR 0061), as the board shows them. What
// needs the list of commands is in commandAskDialog.logic.ts, which is loaded with the window.

/** What a command asks. Each one that waits has a question; its words alone would do for one that came without. */
export const askTitle = (ask: Pick<CommandRun, "question" | "command">): string => ask.question?.title ?? ask.command;

/** "claude-code on engine, an agent", or the owner's computer. */
export const askedBy = ({ by }: Pick<CommandRun, "by">): string => (by.agent ? `${by.name}, an agent` : by.name);

const POPUP = "command-ask ";

/**
 * The requests to pop up for, and those now known. `known` is null until the first read: what waited before this page
 * opened is in the bell, as with notifications.
 */
export function newCommandAsks(
  known: ReadonlySet<string> | null,
  asks: readonly CommandRun[],
): { fresh: CommandRun[]; known: ReadonlySet<string> } {
  return { fresh: known ? asks.filter(({ id }) => !known.has(id)) : [], known: new Set(asks.map(({ id }) => id)) };
}

/**
 * What a request's pop-up says. A click opens the request, which only its id tells: a desktop shell from before it
 * would drop a field it doesn't know.
 */
export const commandAskPopup = (ask: CommandRun): DesktopNotification => ({
  id: `${POPUP}${ask.id}`,
  title: askTitle(ask),
  body: `Asked by ${askedBy(ask)}. It waits for your yes.`,
  taskId: null,
});

/** The request a clicked pop-up is about; null for any other pop-up. */
export const popupAsk = (id: string): string | null => (id.startsWith(POPUP) ? id.slice(POPUP.length) : null);

/** What became of an answer: `late` when it had been answered, taken back or run out by then. */
export type AnswerOutcome = "answered" | "late";
