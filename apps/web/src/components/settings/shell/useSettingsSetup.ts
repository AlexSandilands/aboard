import type { AppSettings } from "@repo/contracts";
import { useMemo } from "react";
import { useSessionInfo, useSettingsSelect } from "~/state/queries";
import { shownProviders } from "../providers.logic";
import type { SettingsSetup } from "./settingsNav.logic";

const selectHasProvider = (settings: AppSettings) => shownProviders(settings.providers).length > 0;

/** What this server and board have that decides which settings pages there are (`isPageShown`). */
export function useSettingsSetup(): SettingsSetup {
  const hasProvider = useSettingsSelect(selectHasProvider);
  const { data, isError } = useSessionInfo();
  // A failed read isn't "no sign-in": the page itself then says what went wrong.
  const signsIn = data ? data.signIn !== "local" : isError ? true : undefined;
  return useMemo(() => ({ signsIn, hasProvider }), [signsIn, hasProvider]);
}
