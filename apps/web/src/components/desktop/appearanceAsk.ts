import { AppRequest, type DesktopAppearanceAnswer, type DesktopBridge } from "@repo/contracts";
import { pickTheme as saveTheme, themeSnapshot } from "~/hooks/useTheme";
import { useAppearance, useCardLayout } from "~/state/ui";
import { isFontFamilyAvailable, isMonospaceFamily } from "~/theme/fonts";
import { changeLook, lookState, pickTheme, themeState, type Look } from "./appearanceAsk.logic";

/** Answers what the command line asks about this page's look, through the desktop app (ADR 0062). */
export function answerAppearanceAsks(bridge: DesktopBridge): void {
  bridge.onAppearanceAsk?.((ask) => {
    // From an app that can be newer than this page.
    const parsed = AppRequest.safeParse(ask);
    if (parsed.success && parsed.data.command === "app theme") return answerTheme(parsed.data.args);
    if (parsed.success && parsed.data.command === "app look") return answerLook(parsed.data.args);
    return { ok: false, error: "The server is older than the app and doesn't know that yet. Update the server." };
  });
}

type Args<C> = Extract<AppRequest, { command: C }>["args"];

function answerTheme(args: Args<"app theme">): DesktopAppearanceAnswer {
  const { theme: mode, themeId, themeHalves: halves, customThemes } = themeSnapshot();
  if (Object.keys(args).length > 0) {
    const picked = pickTheme(args, { mode, themeId, halves }, customThemes);
    if (!picked.ok) return picked;
    saveTheme(() => picked.value);
  }
  const now = themeSnapshot();
  const selection = { mode: now.theme, themeId: now.themeId, halves: now.themeHalves };
  return { ok: true, data: themeState(selection, now.resolvedTheme, now.customThemes) };
}

const lookNow = (): Look => ({ prefs: useAppearance.getState(), card: useCardLayout.getState().layout });

function answerLook(args: Args<"app look">): DesktopAppearanceAnswer {
  if (Object.keys(args).length > 0) {
    const { setPrefs } = useAppearance.getState();
    const { setLayout, layout } = useCardLayout.getState();
    const changed = changeLook(args, lookNow(), { available: isFontFamilyAvailable, monospace: isMonospaceFamily });
    if (!changed.ok) return changed;
    setPrefs(changed.value.prefs);
    if (changed.value.card !== layout) setLayout(changed.value.card);
  }
  return { ok: true, data: lookState(lookNow()) };
}
