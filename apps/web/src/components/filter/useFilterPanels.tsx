import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { LoadFailed } from "~/components/layout/LoadFailed";
import { loadable } from "~/lib/loadable.logic";

/**
 * What is under the field is a script of its own, so the first download stays small. The field isn't: it takes the keys
 * from the moment it opens, and filters without the rest.
 */
const panelsScript = loadable(() => import("./filterPanels.module"));

export type FilterPanels = NonNullable<typeof panelsScript.script>;

/** Fetches the script ahead of its first use. */
export const preloadFilterPanels = (): void => void panelsScript.load();

/** The script once it is there, and what to show `instead` until then. */
export function useFilterPanels(): { panels: FilterPanels | null; instead: ReactNode } {
  const [panels, setPanels] = useState(() => panelsScript.script);
  const [state, setState] = useState<"loading" | "failed" | "retrying">("loading");
  const settle = useEffectEvent(() => {
    setPanels(panelsScript.script);
    setState("failed");
  });
  useEffect(() => {
    if (!panels && state !== "failed") void Promise.resolve(panelsScript.load()).then(settle);
  }, [panels, state]);
  const instead =
    state === "loading" ? (
      // Empty, at the panel's size: it is there before anything could be read.
      <div aria-busy className="flex-1" />
    ) : (
      <LoadFailed
        title="Couldn't load the filters"
        retrying={state === "retrying"}
        onRetry={() => setState("retrying")}
      />
    );
  return { panels, instead };
}
