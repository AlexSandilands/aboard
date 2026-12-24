import type { AppSettings } from "@repo/contracts";
import { useMemo } from "react";
import { useCanManage, useSessionInfo, useSettingsSelect } from "~/state/queries";
import { useSuggestions } from "~/state/suggestions";
import { hasProviderOn } from "../providers.logic";
import { needsCredentials, type SettingsSetup } from "./settingsNav.logic";

const selectHasProvider = (settings: AppSettings) => hasProviderOn(settings.providers);

/** What this server and board have that decides which settings pages there are (`isPageShown`). */
export function useSettingsSetup(): SettingsSetup {
  const hasProvider = useSettingsSelect(selectHasProvider);
  const { data } = useSessionInfo();
  const signsIn = data && needsCredentials(data);
  const suggestions = useSuggestions().data?.items;
  const hasSuggestions = suggestions && suggestions.length > 0;
  const manages = useCanManage();
  return useMemo(
    () => ({ signsIn, hasProvider, hasSuggestions, manages }),
    [signsIn, hasProvider, hasSuggestions, manages],
  );
}
