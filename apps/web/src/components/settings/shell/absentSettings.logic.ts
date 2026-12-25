import {
  type Backups,
  type CurrentServerMove,
  type DeviceList,
  type GithubStatus,
  type MachineBoardAccess,
  OFFERED_PROVIDERS,
  type OldBoardsView,
  PROVIDERS,
  type ProviderSetting,
  type SessionInfo,
} from "@repo/contracts";
import { oldBoardsState } from "../boards/boardFiles.logic";
import { deviceGroups, signedInCounts } from "../devices/devices.logic";
import { ghInUse } from "../githubApp.logic";

/** What is known of the server so far; undefined where it hasn't said. */
export interface ServerFacts {
  signIn: SessionInfo["signIn"] | undefined;
  backups: Pick<Backups, "bucket"> | undefined;
  oldBoards: { data: OldBoardsView | undefined; error: Error | null };
  move: CurrentServerMove | undefined;
  github: GithubStatus | undefined;
  providers: readonly Pick<ProviderSetting, "id" | "enabled">[] | undefined;
  boardAccess: readonly MachineBoardAccess[] | undefined;
  devices: Pick<DeviceList, "devices" | "current"> | undefined;
  /** How many machines have joined. */
  machines: number;
  /** Whether the Cortex page offers this computer. */
  thisComputer: boolean;
}

/**
 * The settings the pages only show while there is something to them, and don't now: a result for one would open a page
 * without it. One the server hasn't answered about counts as not there, so none flashes by.
 */
export function absentSettings({
  signIn,
  backups,
  oldBoards,
  move,
  github,
  providers,
  boardAccess,
  devices,
  machines,
  thisComputer,
}: ServerFacts): ReadonlySet<string> {
  const old = oldBoardsState(oldBoards);
  const signedIn = devices && signedInCounts(deviceGroups(devices), devices.current);
  const arrived = move?.arrived;
  // One line at most, as MoveLine picks it.
  const line = move?.move
    ? "progress"
    : move?.movedTo
      ? "moved-away"
      : arrived && (arrived.canMoveBack || arrived.canDeleteOld)
        ? "arrived"
        : null;
  const shown: Record<string, boolean> = {
    "board.data.backup-bucket": (signIn !== undefined && signIn !== "local") || (backups?.bucket ?? null) !== null,
    "server.boards.old": old !== null && old !== "reading",
    "server.moves.move": !move?.move && !move?.movedTo,
    "server.moves.progress": line === "progress",
    "server.moves.arrived": line === "arrived",
    "server.moves.moved-away": line === "moved-away",
    "server.fleet.this-computer": thisComputer,
    "server.devices.list": (signedIn?.all ?? 0) > 0,
    "server.devices.sign-out-others": (signedIn?.others ?? 0) > 0,
    "integrations.github.gh": ghInUse(github) !== null,
    // With one machine there is nothing to choose between.
    "project.general.run-on": machines > 1,
  };
  // A switched-off provider's page has only its switch and its machines, which each have a row there.
  for (const id of OFFERED_PROVIDERS) {
    const on = providers?.some((p) => p.id === id && p.enabled) ?? false;
    const row = `agents.providers.${id}`;
    shown[PROVIDERS[id].cli ? `${row}.cli-path` : `${row}.connection`] = machines > 0;
    shown[`${row}.handoff-menus`] = on;
    if (id === "t3-code") {
      shown[`${row}.open-links-in`] = on;
      shown[`${row}.agent-threads`] = on;
    } else {
      // Board access lists the machines that have it.
      shown[`${row}.mcp`] =
        on && (boardAccess ?? []).some((m) => m.providers.some((p) => p.provider === id && p.state !== "absent"));
    }
  }
  return new Set(Object.keys(shown).filter((id) => !shown[id]));
}
