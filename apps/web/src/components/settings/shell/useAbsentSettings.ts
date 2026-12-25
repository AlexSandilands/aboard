import type { AppSettings } from "@repo/contracts";
import { useMemo } from "react";
import { useBackups } from "~/state/backups";
import { useOldBoards } from "~/state/boardFiles";
import { useBoardAccess } from "~/state/fleet";
import { useGithubStatus } from "~/state/githubApp";
import { useCanManage, useSessionInfo, useSettingsSelect } from "~/state/queries";
import { useCurrentServerMove } from "~/state/serverMoves";
import { useThisComputerLineShown } from "../fleet/thisComputer";
import { absentSettings } from "./absentSettings.logic";

const selectProviders = ({ providers }: AppSettings) => providers;

/** The settings the pages don't show now (`absentSettings`). Asks the server only while `enabled`: something is typed. */
export function useAbsentSettings(enabled: boolean): ReadonlySet<string> {
  // Only a device that can manage Cortex may ask, and only it has these pages.
  const asks = useCanManage() === true && enabled;
  const signIn = useSessionInfo().data?.signIn;
  const backups = useBackups(asks).data;
  const { data: old, error } = useOldBoards(asks);
  const move = useCurrentServerMove(asks).data;
  const { data: github, error: githubError } = useGithubStatus(asks);
  const providers = useSettingsSelect(selectProviders);
  const boardAccess = useBoardAccess(asks).data;
  const thisComputer = useThisComputerLineShown(asks);
  return useMemo(
    () =>
      absentSettings({
        signIn,
        backups,
        oldBoards: { data: old, error },
        move,
        github: githubError ? undefined : github,
        providers,
        boardAccess,
        thisComputer,
      }),
    [signIn, backups, old, error, move, github, githubError, providers, boardAccess, thisComputer],
  );
}
