import { useMemo } from "react";
import { useBackups } from "~/state/backups";
import { useOldBoards } from "~/state/boardFiles";
import { useCanManage, useSessionInfo } from "~/state/queries";
import { useCurrentServerMove } from "~/state/serverMoves";
import { useThisComputerLineShown } from "../fleet/thisComputer";
import { absentSettings } from "./absentSettings.logic";

/** The settings the pages don't show now (`absentSettings`). Asks the server only while `enabled`: something is typed. */
export function useAbsentSettings(enabled: boolean): ReadonlySet<string> {
  // Only a device that can manage Cortex may ask, and only it has these pages.
  const asks = useCanManage() === true && enabled;
  const signIn = useSessionInfo().data?.signIn;
  const backups = useBackups(asks).data;
  const { data: old, error } = useOldBoards(asks);
  const move = useCurrentServerMove(asks).data;
  const thisComputer = useThisComputerLineShown(asks);
  return useMemo(
    () => absentSettings({ signIn, backups, oldBoards: { data: old, error }, move, thisComputer }),
    [signIn, backups, old, error, move, thisComputer],
  );
}
