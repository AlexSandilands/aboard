import {
  type Backups,
  type BoardList,
  type CortexUpdate,
  type CurrentServerMove,
  type DeviceList,
  type GithubStatus,
  type MachineBoardAccess,
  OFFERED_PROVIDERS,
  type OldBoardsView,
  type Project,
  type ProviderSetting,
  type SessionInfo,
} from "@repo/contracts";
import { oldBoardsState } from "../boards/boardFiles.logic";
import { deviceGroups, signedInCounts } from "../devices/devices.logic";
import { ghInUse } from "../githubApp.logic";
import { projectSettings } from "../projects/projectSettings.logic";
import type { SettingId } from "./settingsIndex.logic";

/** What is known of the server so far; undefined where it hasn't said. */
export interface ServerFacts {
  signIn: SessionInfo["signIn"] | undefined;
  backups: Pick<Backups, "bucket"> | undefined;
  cortexUpdate: Pick<CortexUpdate, "runBy"> | undefined;
  oldBoards: { data: OldBoardsView | undefined; error: Error | null };
  move: CurrentServerMove | undefined;
  github: GithubStatus | undefined;
  providers: readonly Pick<ProviderSetting, "id" | "enabled">[] | undefined;
  boardAccess: readonly MachineBoardAccess[] | undefined;
  devices: Pick<DeviceList, "devices" | "current"> | undefined;
  /** How many machines have joined. */
  machines: number;
  /** The project the Projects page would open on, and whether it is General. */
  project: { project: Project; general: boolean } | null;
  boards: Pick<BoardList, "canManage"> | undefined;
  /** Whether the Cortex page offers this computer. */
  thisComputer: boolean;
  /** The setup guide, where this device has it, and whether a path was chosen in it. */
  setupGuide: { started: boolean } | null;
}

/**
 * The settings the pages only show while there is something to them, and don't now: a result for one would open a page
 * without it. One the server hasn't answered about counts as not there, so none flashes by.
 */
export function absentSettings({
  signIn,
  backups,
  cortexUpdate,
  oldBoards,
  move,
  github,
  providers,
  boardAccess,
  devices,
  machines,
  project,
  boards,
  thisComputer,
  setupGuide,
}: ServerFacts): ReadonlySet<string> {
  const old = oldBoardsState(oldBoards);
  const signedIn = devices && signedInCounts(deviceGroups(devices), devices.current);
  const has = project && projectSettings(project.project, { general: project.general, machines, boards });
  const arrived = move?.arrived;
  // One line at most, as MoveLine picks it.
  const line = move?.move
    ? "progress"
    : move?.movedTo
      ? "moved-away"
      : arrived && (arrived.canMoveBack || arrived.canDeleteOld)
        ? "arrived"
        : null;
  // A build from source has no version to compare, and the desktop app checks for its own.
  const runBy = cortexUpdate?.runBy ?? "source";
  const shown: Partial<Record<SettingId, boolean>> = {
    "board.setup": setupGuide !== null,
    "board.setup.guide": setupGuide !== null,
    "board.setup.path": setupGuide?.started ?? false,
    "server.updates.version": runBy !== "source",
    "server.updates.check": runBy !== "source" && runBy !== "desktop",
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
    "project.general.on-machine": has?.onMachine ?? false,
    "project.general.repository": has?.repository ?? false,
    "project.general.target-branch": has?.targetBranch ?? false,
    "project.general.run-on": has?.runOn ?? false,
    "project.checks": has?.checks ?? false,
    "project.checks.enabled": has?.checks ?? false,
    "project.checks.list": has?.checks ?? false,
    "project.danger-zone.move": has?.move ?? false,
  };
  // A switched-off provider's page has only its switch and its machines, which each have a row there.
  for (const id of OFFERED_PROVIDERS) {
    const on = providers?.some((p) => p.id === id && p.enabled) ?? false;
    shown[`agents.providers.${id}.handoff-menus`] = on;
    if (id === "t3-code") {
      shown[`agents.providers.${id}.connection`] = machines > 0;
      shown[`agents.providers.${id}.open-links-in`] = on;
      shown[`agents.providers.${id}.agent-threads`] = on;
    } else {
      shown[`agents.providers.${id}.cli-path`] = machines > 0;
      // Board access lists the machines that have it.
      shown[`agents.providers.${id}.mcp`] =
        on && (boardAccess ?? []).some((m) => m.providers.some((p) => p.provider === id && p.state !== "absent"));
    }
  }
  return new Set(Object.entries(shown).flatMap(([id, is]) => (is ? [] : [id])));
}
