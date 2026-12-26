import {
  describeWhere,
  whereInput,
  type SailAutomation,
  type SailModeRow,
  type WhereDescription,
  type WhereInput,
} from "@repo/contracts";
import { useMemo } from "react";
import { useApplyWhere } from "~/state/mutations";
import type { ReadBefore } from "~/state/optimistic";
import { useSailModes, useBoard } from "~/state/queries";
import { queryKeys } from "~/state/queryKeys";
import type { WhereScopeWrite } from "~/state/scopeWrites";
import { whereScopes, type WhereScopes } from "./where.logic";

export interface WhereState {
  /** Null until the switches and the board have loaded, so nothing shows a made-up Off. */
  input: WhereInput | null;
  description: WhereDescription | null;
  scopes: WhereScopes | null;
  /**
   * Saves an edit: the writes it comes to, given the switches as they are when it is saved. `read` is for the settings
   * they depend on.
   */
  change: (edit: (input: WhereInput, read: ReadBefore) => readonly WhereScopeWrite[]) => void;
  /** The switches query's error, so a failed load can say so instead of staying a skeleton. */
  error: Error | null;
}

/** One automation's modes at every scope, read as the Where it runs widget needs them, and the way to save an edit. */
export function useWhere(automation: Pick<SailAutomation, "key" | "epicScope">): WhereState {
  const modes = useSailModes();
  const board = useBoard();
  const { mutate: apply } = useApplyWhere(automation.key);
  const scopes = useMemo(() => whereScopes(board.data, automation.epicScope), [board.data, automation.epicScope]);
  const input = useMemo(
    () => (modes.data && scopes ? whereInput(modes.data, automation.key, scopes.projects, scopes.epics) : null),
    [modes.data, scopes, automation.key],
  );
  const description = useMemo(() => (input ? describeWhere(input) : null), [input]);
  const change: WhereState["change"] = (edit) => {
    if (!scopes) return;
    const { projects, epics } = scopes;
    apply((read) => {
      const rows = read<SailModeRow[]>(queryKeys.sailModes);
      return rows ? edit(whereInput(rows, automation.key, projects, epics), read) : [];
    });
  };
  return { input, description, scopes, change, error: modes.error ?? board.error ?? null };
}
