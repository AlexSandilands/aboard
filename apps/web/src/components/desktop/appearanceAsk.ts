import type { DesktopBridge } from "@repo/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { pickTheme, themeSnapshot } from "~/hooks/useTheme";
import { focusedField } from "~/lib/drafts";
import { useAppearance, useCardLayout } from "~/state/ui";
import { isFontFamilyAvailable, isMonospaceFamily } from "~/theme/fonts";
import { answerAsk, unsavedWork, type PageLook } from "./appearanceAsk.logic";
import { blockInput } from "./blockInput";
import { createLeaving } from "./leaving.logic";

const page: Omit<PageLook, "unsaved"> = {
  theme: () => {
    const { theme: mode, themeId, themeHalves: halves, resolvedTheme: shown, customThemes: custom } = themeSnapshot();
    return { selection: { mode, themeId, halves }, shown, custom };
  },
  saveTheme: (selection) => pickTheme(() => selection),
  look: () => ({ prefs: useAppearance.getState(), card: useCardLayout.getState().layout }),
  saveLook: ({ prefs, card }) => {
    useAppearance.getState().setPrefs(prefs);
    if (card !== useCardLayout.getState().layout) useCardLayout.getState().setLayout(card);
  },
  fonts: { available: isFontFamilyAvailable, monospace: isMonospaceFamily },
  ...createLeaving(blockInput),
};

/** Answers what the command line asks about this page's look and its unsaved work, through the desktop app (ADR 0062). */
export function answerAppearanceAsks(bridge: DesktopBridge, queryClient: QueryClient): void {
  const unsaved = () => unsavedWork(queryClient, focusedField());
  bridge.onAppearanceAsk?.((ask) => answerAsk(ask, { ...page, unsaved }));
}
