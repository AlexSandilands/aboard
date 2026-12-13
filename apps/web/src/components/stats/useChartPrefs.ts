import { storageKey } from "@repo/contracts";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { DEFAULT_CHART_PREFS, legacyChartId, parseChartPrefs, type ChartPrefs, type ChartScale } from "./stats.logic";

export type ChartPrefsState = {
  prefs: ChartPrefs;
  setHidden: (hidden: string[]) => void;
  setScale: (scale: ChartScale) => void;
};

/** A card's chart preferences, given to the chart inside it so the card header's scale switch and the legend share them. */
export const ChartPrefsContext = createContext<ChartPrefsState | null>(null);

const keyFor = (id: string) => storageKey(`stats-chart:${id}`);

function read(id: string): ChartPrefs {
  try {
    return parseChartPrefs(localStorage.getItem(keyFor(id)) ?? localStorage.getItem(keyFor(legacyChartId(id))));
  } catch {
    // Storage blocked (a private window, cleared site data): the chart starts with everything on.
    return DEFAULT_CHART_PREFS;
  }
}

function write(id: string, prefs: ChartPrefs) {
  try {
    localStorage.setItem(keyFor(id), JSON.stringify(prefs));
  } catch {
    // Not remembered this time; the choice still holds until the page closes.
  }
}

/** The hidden series and y scale of the chart with this id, remembered in this browser. */
export function useChartPrefs(id: string): ChartPrefsState {
  const [prefs, setPrefs] = useState(() => read(id));
  const update = useCallback(
    (patch: Partial<ChartPrefs>) =>
      setPrefs((current) => {
        const next = { ...current, ...patch };
        write(id, next);
        return next;
      }),
    [id],
  );
  return useMemo(
    () => ({ prefs, setHidden: (hidden) => update({ hidden }), setScale: (scale) => update({ scale }) }),
    [prefs, update],
  );
}

/** The preferences of the card a chart sits in, or ones that last only while it's shown when it sits in none. */
export function useCardChartPrefs(): ChartPrefsState {
  const card = useContext(ChartPrefsContext);
  const [prefs, setPrefs] = useState(DEFAULT_CHART_PREFS);
  const local = useMemo<ChartPrefsState>(
    () => ({
      prefs,
      setHidden: (hidden) => setPrefs((p) => ({ ...p, hidden })),
      setScale: (scale) => setPrefs((p) => ({ ...p, scale })),
    }),
    [prefs],
  );
  return card ?? local;
}
