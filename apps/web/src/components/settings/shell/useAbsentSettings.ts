import type { AppSettings } from "@repo/contracts";
import { useLocation } from "@tanstack/react-router";
import { useMemo } from "react";
import { useBackups } from "~/state/backups";
import { useOldBoards } from "~/state/boardFiles";
import { useBoards } from "~/state/boards";
import { useCortexUpdate } from "~/state/cortexUpdate";
import { useConnection } from "~/state/connection";
import { useDevices } from "~/state/devices";
import { useBoardAccess, useFleet } from "~/state/fleet";
import { useGithubStatus } from "~/state/githubApp";
import { useCanManage, usePageProject, useSessionInfo, useSettingsSelect } from "~/state/queries";
import { useCurrentServerMove } from "~/state/serverMoves";
import { useThisComputerLineShown } from "../fleet/thisComputer";
import { absentSettings } from "./absentSettings.logic";
import { projectKept } from "./settingsNav.logic";

const selectGuideStarted = ({ setupGuide }: AppSettings) => setupGuide.path !== null;
const selectProviders = ({ providers }: AppSettings) => providers;

/** The settings the pages don't show now (`absentSettings`). Asks the server only while `enabled`: something is typed. */
export function useAbsentSettings(enabled: boolean): ReadonlySet<string> {
  // What is on the Server pages, Backups and Sign-in & devices: only a device that can manage Cortex may ask, and only it has them.
  const asks = useCanManage() === true && enabled;
  const signIn = useSessionInfo().data?.signIn;
  const backups = useBackups(asks).data;
  const cortexUpdate = useCortexUpdate(asks).data;
  const { data: old, error } = useOldBoards(asks);
  const move = useCurrentServerMove(asks).data;
  const devices = useDevices(asks).data;
  // Providers, Source control & issues and Projects are on every device.
  const { data: github, error: githubError } = useGithubStatus(enabled);
  const providers = useSettingsSelect(selectProviders);
  const boardAccess = useBoardAccess(enabled).data;
  const machines = useFleet(enabled).data?.machines.length ?? 0;
  // A result opens the project the page shows, or its first from another page, which may lack what others have.
  const project = usePageProject(useLocation({ select: (location) => projectKept("projects", location) }));
  const boards = useBoards().data;
  const thisComputer = useThisComputerLineShown(asks);
  const archived = useConnection((s) => s.archived);
  const guideStarted = useSettingsSelect(selectGuideStarted) ?? false;
  const hasGuide = asks && !archived;
  return useMemo(
    () =>
      absentSettings({
        signIn,
        backups,
        cortexUpdate,
        oldBoards: { data: old, error },
        move,
        github: githubError ? undefined : github,
        providers,
        boardAccess,
        devices,
        machines,
        project,
        boards,
        thisComputer,
        setupGuide: hasGuide ? { started: guideStarted } : null,
      }),
    [
      signIn,
      backups,
      cortexUpdate,
      old,
      error,
      move,
      github,
      githubError,
      providers,
      boardAccess,
      devices,
      machines,
      project,
      boards,
      thisComputer,
      hasGuide,
      guideStarted,
    ],
  );
}
