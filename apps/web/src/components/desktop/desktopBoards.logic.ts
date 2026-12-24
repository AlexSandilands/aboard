import type { DesktopBoardChoice, DesktopBoardList, DesktopBoards, DesktopBridge } from "@repo/contracts";

// What Settings › General › Desktop app shows of the app's boards (docs/features/desktop.md#boards-on-a-cortex): the list the
// tray has too, and where the app stands with Cortex.

/** The picker's value for Cortex's default board, which a choice has no id for. Never a board id, which has 8 characters. */
const DEFAULT_VALUE = "default";

/** A board's value in the picker: its id, or DEFAULT_VALUE for Cortex's default board. */
export const choiceValue = ({ board }: DesktopBoardChoice): string => board ?? DEFAULT_VALUE;

export const choiceOf = (value: string): DesktopBoardChoice => ({ board: value === DEFAULT_VALUE ? null : value });

export interface PickerOption {
  value: string;
  label: string;
}

/** The picker's options. The board on screen is marked by its value, a null board by the default's. */
export function pickerOptions({ list }: DesktopBoards): PickerOption[] {
  return list.boards.map((board) => ({
    value: choiceValue({ board: board.isDefault ? null : board.id }),
    label: board.archived ? `${board.name} (archived)` : board.name,
  }));
}

/** The value of the board on screen as the picker has it: the default board is Cortex's start page. */
export function shownValue({ shown, list }: DesktopBoards): string {
  const isDefault = list.boards.find(({ id }) => id === shown.board)?.isDefault ?? false;
  return choiceValue({ board: isDefault ? null : shown.board });
}

/** One line on why the list has no boards, when it can't list them. */
export function listProblem(list: DesktopBoardList): string | null {
  switch (list.status) {
    case "ok":
    case "not-set":
      return null;
    case "loading":
      return "Looking…";
    case "signed-out":
      return "The app isn't signed in to Cortex.";
    case "unreachable":
      return list.error ? `Cortex can't be reached: ${list.error}` : "Cortex can't be reached.";
  }
}

export const cortexHost = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

export type BoardsBridge = Required<
  Pick<DesktopBridge, "getBoards" | "onBoards" | "showBoard" | "signInToCortex" | "cancelCortexSignIn">
>;

/** The shell's board methods, or null in a browser or a shell from before Cortex, which then shows no board rows. */
export function boardsBridgeOf(bridge: DesktopBridge | null): BoardsBridge | null {
  if (!bridge?.getBoards || !bridge.onBoards || !bridge.showBoard) return null;
  if (!bridge.signInToCortex || !bridge.cancelCortexSignIn) return null;
  return bridge as BoardsBridge;
}
