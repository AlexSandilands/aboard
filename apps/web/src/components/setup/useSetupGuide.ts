import type { AppSettings, SetupGuide, SetupItem, SetupReturn, SetupStatus } from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { type PageMarks, pageMarks, providerTrouble } from "~/components/settings/shell/waiting.logic";
import { useBoardAccess } from "~/state/fleet";
import { useConnection } from "~/state/connection";
import { useUpdateSettings } from "~/state/mutations";
import { useCanManage, useSettingsSelect } from "~/state/queries";
import { useSetupStatus } from "~/state/setup";
import type { SettingsPageId } from "~/components/settings/shell/settingsNav.logic";
import { type GuidePlace, missingItems, resumeAt, SETUP_ITEM_IDS, SETUP_ITEMS, suggestsSetup } from "./setup.logic";

const selectGuide = (settings: AppSettings) => settings.setupGuide;

export interface Setup {
  guide: SetupGuide;
  /** Undefined until the server has said what is there. */
  status: SetupStatus | undefined;
  /** What Settings marks. */
  missing: SetupItem[];
}

/**
 * What of the setup guide this device shows; null for one that can't manage Cortex, and on an archived board. Not for a
 * lost connection: what reminds of the guide would come and go with it.
 */
export function useSetup(): Setup | null {
  const status = useSetupStatus();
  const guide = useSettingsSelect(selectGuide);
  const manages = useCanManage() === true;
  const archived = useConnection((s) => s.archived);
  if (!manages || !guide || archived) return null;
  return { guide, status, missing: missingItems(guide, status) };
}

/** The settings pages with something missing on them, which get a dot. */
export function useNotSetUpPages(): ReadonlySet<SettingsPageId> {
  const items = useSetup()?.missing.join() ?? "";
  return useMemo(
    () => new Set(SETUP_ITEM_IDS.filter((id) => items.split(",").includes(id)).map((id) => SETUP_ITEMS[id].page)),
    [items],
  );
}

/**
 * What is wrong with the agents on the machines, for Settings' dots (`providerTrouble`): from the same answer as the
 * Providers page, and only where the guide's dots show. Not while the user silenced that no agent is connected at all.
 */
export function useProviderTrouble(): string | null {
  const setup = useSetup();
  const access = useBoardAccess(setup !== null).data;
  if (!setup?.status || !access) return null;
  return setup.status.agents === "missing" && setup.guide.quiet.agents ? null : providerTrouble(access);
}

/** The settings pages with a warning dot, and what each stands for. */
export function usePageMarks(): PageMarks {
  const notSetUp = useNotSetUpPages();
  const trouble = useProviderTrouble();
  return useMemo(() => pageMarks(notSetUp, trouble), [notSetUp, trouble]);
}

/**
 * Opens the guide where it was left, or at `place`. `from`: that step alone, which then goes back there. `set`: what is
 * picked on Sail's step meanwhile. `replace`: the browser's Back leaves out where it is now.
 */
export function useOpenGuide() {
  const navigate = useNavigate();
  return useCallback(
    (place: GuidePlace, { from = [], set, replace = false }: Partial<SetupReturn> & { replace?: boolean } = {}) =>
      navigate({
        to: "/setup",
        replace,
        search: {
          ...(place === "choose" ? {} : { step: place }),
          ...(from.length > 0 ? { from: [...from] } : {}),
          ...(set ? { set } : {}),
        },
      }),
    [navigate],
  );
}

/** The same at what is left of the chosen path, for the buttons that open the whole guide. */
export function useResumeGuide() {
  const open = useOpenGuide();
  return useCallback(({ guide, status }: Setup) => open(resumeAt(guide.path, status)), [open]);
}

/** Saves what the user said to the guide. `quiet`: a failure is not said, for what they didn't ask for. */
export function useSaveGuide({ quiet = false } = {}) {
  const { mutate } = useUpdateSettings(quiet ? null : "Couldn't save the setup guide");
  return useCallback((setupGuide: Partial<SetupGuide>) => mutate({ setupGuide }), [mutate]);
}

/** Stops reminding of one thing that isn't set up: its dot and its line in Settings go. */
export function useSilence() {
  const save = useSaveGuide();
  return useCallback((item: SetupItem) => save({ quiet: { [item]: true } }), [save]);
}

export const SETUP_DISMISS = "Dismiss. The guide stays in Settings";

/** The guide as the board suggests it while much is missing, in the top bar or a phone's sidebar; null when it doesn't. */
export function useSetUpSuggestion() {
  const setup = useSetup();
  const resume = useResumeGuide();
  const save = useSaveGuide();
  if (!setup || !suggestsSetup(setup.guide, setup.status)) return null;
  const left = setup.missing.filter((item) => item !== "backup").map((item) => SETUP_ITEMS[item].name);
  return {
    label: setup.guide.path === null ? "Set up" : "Finish setup",
    missing: `Not set up yet: ${left.join(", ")}`,
    open: () => void resume(setup),
    dismiss: () => save({ buttonDismissed: true }),
  };
}
