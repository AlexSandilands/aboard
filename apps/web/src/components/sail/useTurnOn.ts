import { type SailAutomation, type SailOnMode, whereInput } from "@repo/contracts";
import { useTurnOnAutomations } from "~/state/mutations";
import { useBoard, useSailModes } from "~/state/queries";
import { turnOnWrites } from "./turnOn.logic";
import { whereScopes } from "./where.logic";

/** Switches several automations on at once, for all projects: the Turn on window's and the setup guide's. */
export function useTurnOn() {
  const modes = useSailModes().data;
  const board = useBoard().data;
  const turnOn = useTurnOnAutomations();
  return {
    /** What is on already is known, which decides what is written. */
    ready: modes !== undefined && board !== undefined,
    /** The mode being applied; null while nothing is. */
    applying: turnOn.isPending ? turnOn.variables.mode : null,
    apply: (
      automations: ReadonlyArray<Pick<SailAutomation, "key" | "title" | "epicScope">>,
      mode: SailOnMode,
      onSuccess: () => void,
    ) => {
      if (!modes) return;
      const changes = automations.flatMap((automation) => {
        const scopes = whereScopes(board, automation.epicScope);
        if (!scopes) return [];
        const input = whereInput(modes, automation.key, scopes.projects, scopes.epics);
        return [{ automation: automation.key, title: automation.title, writes: turnOnWrites(input, mode) }];
      });
      turnOn.mutate({ changes, mode }, { onSuccess });
    },
  };
}
