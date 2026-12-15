import type {
  DesktopBoardChoice,
  DesktopBoardGroup,
  DesktopBoards,
  DesktopBridge,
  DesktopServer,
} from "@repo/contracts";

// What Settings › Desktop app shows of the app's boards (docs/features/desktop.md#boards-on-a-cortex): the list the
// tray has too, and where the app stands with Cortex.

export const SERVER_LABELS: Record<DesktopServer, string> = { local: "This computer", cortex: "Cortex" };

/** A board's value in the picker: its server and id, the server's default board having none. */
export const choiceValue = ({ server, board }: DesktopBoardChoice): string => `${server}:${board ?? ""}`;

export function choiceOf(value: string): DesktopBoardChoice | null {
  const [server, board] = value.split(":");
  if (server !== "local" && server !== "cortex") return null;
  return { server, board: board || null };
}

export interface PickerOption {
  value: string;
  label: string;
}

/** The picker's options, a group per server. The board on screen is marked by its value, a null board by the default's. */
export function pickerGroups(
  boards: DesktopBoards,
): { server: DesktopServer; label: string; options: PickerOption[] }[] {
  return boards.groups
    .filter((group) => group.boards.length > 0)
    .map((group) => ({
      server: group.server,
      label: SERVER_LABELS[group.server],
      options: group.boards.map((board) => ({
        value: choiceValue({ server: group.server, board: board.isDefault ? null : board.id }),
        label: board.archived ? `${board.name} (archived)` : board.name,
      })),
    }));
}

/** The value of the board on screen as the picker has it: the default board is the server's start page. */
export function shownValue({ shown, groups }: DesktopBoards): string {
  const group = groups.find(({ server }) => server === shown.server);
  const isDefault = group?.boards.find(({ id }) => id === shown.board)?.isDefault ?? false;
  return choiceValue({ server: shown.server, board: isDefault ? null : shown.board });
}

/** One line on how a group stands, when it can't list boards. */
export function groupProblem(group: DesktopBoardGroup | undefined): string | null {
  switch (group?.status) {
    case undefined:
    case "ok":
    case "not-set":
      return null;
    case "loading":
      return "Looking…";
    case "signed-out":
      return "The app isn't signed in to Cortex.";
    case "unreachable": {
      // Said under the board on screen, which may be the other server's: name the one that can't be reached.
      const who = group.server === "cortex" ? "Cortex" : "This computer's server";
      return group.error ? `${who} can't be reached: ${group.error}` : `${who} can't be reached.`;
    }
    case "stopped":
      return "This computer's server isn't running.";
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
  Pick<
    DesktopBridge,
    | "getBoards"
    | "onBoards"
    | "showBoard"
    | "setCortexAddress"
    | "signInToCortex"
    | "cancelCortexSignIn"
    | "signOutOfCortex"
  >
>;

/** The shell's board methods, or null in a browser or a shell from before Cortex, which then shows no board rows. */
export function boardsBridgeOf(bridge: DesktopBridge | null): BoardsBridge | null {
  if (!bridge?.getBoards || !bridge.onBoards || !bridge.showBoard || !bridge.setCortexAddress) return null;
  if (!bridge.signInToCortex || !bridge.cancelCortexSignIn || !bridge.signOutOfCortex) return null;
  return bridge as BoardsBridge;
}
