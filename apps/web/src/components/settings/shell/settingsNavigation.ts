import { SAIL_ALL_RUNS } from "@repo/contracts";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useCallback } from "react";
import { closeAppWindow } from "~/components/layout/AppRouteModal";
import { useRunsWindow } from "~/state/runsWindow";
import { useSettingsNav } from "~/state/ui";
import {
  automationOfTarget,
  editorListSection,
  FIRST_SETTINGS_PAGE,
  isEditorPath,
  isRunsTarget,
  parseSettingsTarget,
  projectKept,
  providerOfTarget,
} from "./settingsNav.logic";
import type { SettingsTarget } from "./settingsIndex.logic";
import { scopeSearch } from "./settingsScope.logic";

/** History state for opening an editor sub-page from its list, so leaving it can step back instead. */
export const FROM_SETTINGS_LIST = { settingsEditorFromList: true } as const;

/**
 * Opens Settings at a target: a page (`"tasks"`), a section (`"project.overrides"`) or a row
 * (`"sail.limits.timeout"`), on whichever page shows it. `project` picks the project (`?project=`; null is All
 * projects): the one the Projects page shows, the one a board row it overrides opens on there, or the run history's
 * filter. Without it the Projects page keeps the one it showed, like T3's `retainSettingsScope`; a Providers target
 * (`"agents.providers.codex.cli-path"`) picks the provider. The anchor goes in the URL hash
 * and is scrolled to once it renders, which the router can't do for content still loading. `highlight` flashes it
 * once it is in view.
 */
export function useOpenSettings() {
  const navigate = useNavigate();
  const router = useRouter();
  return useCallback(
    (
      target: SettingsTarget = FIRST_SETTINGS_PAGE,
      options: { project?: string | null; replace?: boolean; highlight?: boolean } = {},
    ) => {
      const { page, anchor } = parseSettingsTarget(target, options.project) ?? {
        page: FIRST_SETTINGS_PAGE,
        anchor: null,
      };
      const current = projectKept(page, router.state.location);
      const scope = scopeSearch(options.project === undefined ? current : options.project);
      useSettingsNav.getState().requestScroll(anchor ?? page, options.highlight);
      const at = { hash: anchor ?? "", hashScrollIntoView: false, replace: options.replace };
      // The run history is a window over the Automations page, opened once the page is there: a move closes it.
      if (isRunsTarget(anchor)) {
        void navigate({ to: "/settings/$page", params: { page }, search: {}, replace: options.replace }).then(() =>
          useRunsWindow.getState().show(SAIL_ALL_RUNS, scope),
        );
        return;
      }
      const automation = automationOfTarget(anchor);
      // A provider's section or row selects that provider on the Providers page.
      const provider = providerOfTarget(anchor);
      void navigate({
        to: "/settings/$page",
        params: { page },
        search: { ...scope, ...(provider ? { provider } : automation ? { automation } : {}) },
        ...at,
      });
    },
    [navigate, router],
  );
}

/**
 * Leaves an editor sub-page for the section listing what it edits (Cancel, Save and Esc all do this). Opened from that
 * list, it steps back in history, so the browser's Back doesn't land on the same page again; opened from a link or
 * a reload, it goes to the list as a new entry. Either way the section is scrolled into view.
 */
export function useLeaveEditor() {
  const router = useRouter();
  const openSettings = useOpenSettings();
  return useCallback(() => {
    const { pathname, state } = router.state.location;
    const section = editorListSection(pathname);
    if (section && state.settingsEditorFromList && router.history.canGoBack()) {
      useSettingsNav.getState().requestScroll(section);
      router.history.back();
      return;
    }
    openSettings(section ?? undefined);
  }, [router, openSettings]);
}

/** What Esc does in Settings: leave an editor for its page, and close the window from a page. */
export function useSettingsBack(): () => unknown {
  const inEditor = useLocation({ select: (location) => isEditorPath(location.pathname) });
  const leaveEditor = useLeaveEditor();
  return inEditor ? leaveEditor : closeAppWindow;
}

/**
 * Leaves a window (Settings or Stats) for the board as it was when the window opened, which is also what the board
 * behind it has been showing. The windows call this once they have closed (`AppRouteModal`'s `onClosed`).
 */
export function useLeaveWindow() {
  const navigate = useNavigate();
  return useCallback(() => {
    void navigate({ to: "/", search: useSettingsNav.getState().boardReturn });
  }, [navigate]);
}
