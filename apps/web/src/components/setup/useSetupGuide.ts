import type { AppSettings, SetupGuide, SetupItem, SetupStatus } from "@repo/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { useReadOnly } from "~/state/connection";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { useSetupStatus } from "~/state/setup";
import { type GuideFrom, type GuidePlace, missingItems, resumeAt } from "./setup.logic";

const selectGuide = (settings: AppSettings) => settings.setupGuide;

export interface Setup {
  guide: SetupGuide;
  status: SetupStatus;
  /** What Settings marks. */
  missing: SetupItem[];
}

/**
 * What of the setup guide this device shows: null for one that can't manage Cortex, on a board that takes no edits, and
 * until the server has said what is there.
 */
export function useSetup(): Setup | null {
  const status = useSetupStatus();
  const guide = useSettingsSelect(selectGuide);
  const readOnly = useReadOnly();
  if (!status || !guide || readOnly) return null;
  return { guide, status, missing: missingItems(guide, status) };
}

/** Opens the guide where it was left, or at `place`; `from`: that step alone, which then goes back there. */
export function useOpenGuide() {
  const navigate = useNavigate();
  return useCallback(
    (place: GuidePlace, from: readonly GuideFrom[] = []) =>
      navigate({
        to: "/setup",
        search: {
          ...(place === "choose" ? {} : { step: place }),
          ...(from.length > 0 ? { from: [...from] } : {}),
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

/** Saves what the user said to the guide. */
export function useSaveGuide() {
  const { mutate } = useUpdateSettings("Couldn't save the setup guide");
  return useCallback((setupGuide: Partial<SetupGuide>) => mutate({ setupGuide }), [mutate]);
}
