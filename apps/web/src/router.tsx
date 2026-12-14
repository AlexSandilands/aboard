import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
  type ParsedLocation,
} from "@tanstack/react-router";
import { BoardFilterParams, type TaskDetail } from "@repo/contracts";
import { z } from "zod";
import { resolveTaskNumber } from "./components/board/taskNumberLink.logic.ts";
import { RunHistorySearch } from "./components/sail/runHistory.logic.ts";
import { AppFrame } from "./components/layout/AppFrame.tsx";
import { boardBase } from "./lib/boardAddress.ts";
import {
  boardSnapshotMotion,
  holdUrlWrites,
  installUrlHold,
  prepareBoardTransition,
  snapshotMotionSupported,
} from "./lib/boardMotion.ts";
import { api } from "./lib/api.ts";
import { panelTransitionType } from "./lib/boardMotion.logic.ts";
import { SailLimitsPage } from "./components/sail/SailPage.tsx";
import {
  SailRunsPage,
  AutomationRequestPage,
  CustomAutomationEditorPage,
  CustomAutomationImportPage,
  RuleEditorPage,
  TemplateEditorPage,
} from "./components/settings/pages/EditorPages.tsx";
import { SettingsGroupPage } from "./components/settings/pages/SettingsGroupPage.tsx";
import { SettingsShell } from "./components/settings/SettingsShell.tsx";
import {
  automationOfTarget,
  isSettingsGroup,
  providerOfTarget,
  redirectSettingsTarget,
} from "./components/settings/settingsNav.logic.ts";
import { SocialFeedPage } from "./components/social/SocialFeedPage.tsx";
import { StatsPage } from "./components/stats/StatsPage.tsx";
import { parseStatsPeriod } from "./components/stats/stats.logic.ts";

/**
 * Board search params: `task` opens the detail panel, `expanded` shows it in the task window instead of docked (see
 * `taskWindow.logic.ts`), and the rest are the board's filters (`BoardFilterParams`: the project scope, the epic,
 * labels, status, text and so on), which a saved view holds too. `expanded` is not a filter, so saved views don't
 * hold it.
 */
export const BoardSearch = BoardFilterParams.extend({
  task: z.union([z.string(), z.number()]).transform(String).optional().catch(undefined),
  expanded: z.literal(true).optional().catch(undefined),
});
export type BoardSearch = z.infer<typeof BoardSearch>;

const rootRoute = createRootRoute({ component: () => <Outlet /> });

// Pathless layout around every page. It renders the shell and the board itself, and keeps both mounted behind the
// Settings and Stats windows (see `AppFrame`).
const appRoute = createRoute({ getParentRoute: () => rootRoute, id: "_app", component: AppFrame });

async function redirectToResolved(resolving: Promise<BoardSearch | null>): Promise<void> {
  const search = await resolving;
  if (search) throw redirect({ to: "/", search, replace: true });
}

export const boardRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  validateSearch: (search) => BoardSearch.parse(search),
  // A copied link names its task by number (`?task=378`): the address gets the uuid before the board reads it.
  beforeLoad: ({ search }) => {
    const resolving = resolveTaskNumber(search, (ref) => api<TaskDetail>(`/api/tasks/${encodeURIComponent(ref)}`));
    return resolving ? redirectToResolved(resolving) : undefined;
  },
  // No component: `AppFrame` renders the board, so it isn't remounted when a window opens over it.
  component: () => null,
});

/**
 * `?project=` on every settings route: the project the Projects page shows (none is All projects, which asks for
 * one), the run history's project filter, and on an old link from when every page had the picker, the project whose
 * row it meant.
 */
const SettingsProjectSearch = z.object({ project: z.string().min(1).optional().catch(undefined) });
/** The settings pages' search: the project, the provider the Providers page edits, or the automation Sail shows. */
const SettingsGroupSearch = SettingsProjectSearch.extend({
  provider: z.string().optional(),
  automation: z.string().optional(),
});

/**
 * Where an old settings link goes once its target has moved: a group page with the target as its hash, and the
 * provider or automation it selects.
 */
function movedSettingsRedirect(moved: string, search: { provider?: string; project?: string }) {
  const group = moved.split(".")[0]!;
  // The project goes along: an old link into a project's settings lands on its row on the Projects page.
  const scope = search.project ? { project: search.project } : {};
  const selected = search.provider ?? providerOfTarget(moved);
  const automation = automationOfTarget(moved);
  return redirect({
    to: "/settings/$group",
    params: { group },
    search: { ...scope, ...(selected ? { provider: selected } : automation ? { automation } : {}) },
    hash: moved,
    replace: true,
  });
}
/** `draft` opens an automation an agent drafted (docs/features/sail.md#drafts). */
// `draft`: an agent's draft to review. `recipe`: one of AUTOMATION_RECIPES, opened like a file someone shared.
const ImportSearch = z.object({ draft: z.string().optional(), recipe: z.string().optional() });

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  validateSearch: (search) => SettingsProjectSearch.parse(search),
  component: SettingsShell,
});

const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/settings/$group", params: { group: "board" }, replace: true });
  },
});

export const settingsGroupRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "$group",
  validateSearch: (search) => SettingsGroupSearch.parse(search),
  beforeLoad: ({ params, location }) => {
    const hash = decodeURIComponent(location.hash.replace(/^#/, ""));
    const project = (location.search as { project?: string }).project;
    if (!isSettingsGroup(params.group)) {
      // The old Providers and Models pages are sections of Agents now; anything else goes to the first page.
      const moved = redirectSettingsTarget(hash || params.group, project);
      const group = moved.split(".")[0]!;
      if (!isSettingsGroup(group))
        throw redirect({ to: "/settings/$group", params: { group: "board" }, replace: true });
      throw movedSettingsRedirect(moved, location.search);
    }
    // An old link into Integrations (`#integrations.claude-code.cli-path`) goes to where that setting is now, and one
    // to a row a project overrides, in that project's scope, to the Projects page.
    const moved = hash ? redirectSettingsTarget(hash, project) : hash;
    if (moved !== hash) throw movedSettingsRedirect(moved, { project });
  },
  component: SettingsGroupPage,
});

// The agents' social network's feed, reached only from the hidden section in Settings (docs/features/social.md).
const socialRoute = createRoute({ getParentRoute: () => appRoute, path: "/social", component: SocialFeedPage });

/** `?project=` (project ids, comma-separated; none is the whole board) and `?weeks=` (4, 12 or 52) on the stats page. */
const StatsSearch = z.object({
  project: z.string().min(1).optional().catch(undefined),
  weeks: z.unknown().optional().transform(parseStatsPeriod),
});

const statsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/stats",
  validateSearch: (search) => StatsSearch.parse(search),
  component: StatsPage,
});

// Editors are sub-pages; "new" stands for one not saved yet.
export const templateEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "tasks/templates/$templateId",
  component: TemplateEditorPage,
});

// A static path wins over `$customId`, so "import" never reads as an automation's id.
export const customAutomationImportRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "sail/custom/import",
  validateSearch: (search) => ImportSearch.parse(search),
  component: CustomAutomationImportPage,
});

export const customAutomationEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "sail/custom/$customId",
  component: CustomAutomationEditorPage,
});

export const automationRequestRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "sail/custom/$customId/review",
  component: AutomationRequestPage,
});

// The Sail page's Runs tab: an automation's run history, or every automation's with `all`; the filters are
// search params.
export const sailRunsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "sail/runs/$automation",
  validateSearch: (search) => RunHistorySearch.parse(search),
  component: SailRunsPage,
});

// The Sail page's Limits & safety tab. A static path, so it wins over `$group`-style reads of "limits".
export const sailLimitsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "sail/limits",
  component: SailLimitsPage,
});

export const ruleEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "project/recurring/$ruleId",
  validateSearch: (search) => SettingsProjectSearch.parse(search),
  component: RuleEditorPage,
});

// Dev-only component gallery; the DEV guard lets the production build drop it entirely.
const devRoutes = import.meta.env.DEV
  ? [
      createRoute({
        getParentRoute: () => rootRoute,
        path: "/__gallery",
        component: lazyRouteComponent(() => import("./dev/StyleGallery.tsx"), "StyleGallery"),
      }),
    ]
  : [];

/** The panel transition a board navigation runs with smooth board motion, or null for none (lib/boardMotion.ts). */
function boardPanelTransition(fromLocation: ParsedLocation | undefined, toLocation: ParsedLocation) {
  if (!boardSnapshotMotion() || fromLocation?.pathname !== "/" || toLocation.pathname !== "/") return null;
  return panelTransitionType(
    (fromLocation.search as { task?: unknown }).task,
    (toLocation.search as { task?: unknown }).task,
    (toLocation.search as { expanded?: unknown }).expanded,
  );
}

// Before the router creates its history, which must find the held methods as the browser's own (installUrlHold).
if (snapshotMotionSupported()) installUrlHold();

export const router = createRouter({
  // A board other than the server's first one is at `/b/<id>/`; routes and links are written without it.
  basepath: boardBase || "/",
  routeTree: rootRoute.addChildren([
    appRoute.addChildren([
      boardRoute,
      socialRoute,
      statsRoute,
      settingsRoute.addChildren([
        settingsIndexRoute,
        settingsGroupRoute,
        templateEditorRoute,
        customAutomationImportRoute,
        customAutomationEditorRoute,
        automationRequestRoute,
        sailRunsRoute,
        sailLimitsRoute,
        ruleEditorRoute,
      ]),
    ]),
    ...devRoutes,
  ]),
  // Smooth board motion (lib/boardMotion.ts): the task panel opening or closing on the board runs as a View
  // Transition. Any other navigation returns false, which skips the transition.
  defaultViewTransition: snapshotMotionSupported() && {
    types: ({ fromLocation, toLocation }) => {
      const type = boardPanelTransition(fromLocation, toLocation);
      if (!type) return false;
      prepareBoardTransition("panel");
      return [type];
    },
  },
});

// The router writes the browser's URL in a microtask after this, and starts the transition just after: a URL written in
// that window costs the transition its old snapshots, so it waits until the transition is ready (holdUrlWrites).
router.subscribe("onBeforeNavigate", ({ fromLocation, toLocation }) => {
  if (boardPanelTransition(fromLocation, toLocation)) holdUrlWrites();
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
  interface HistoryState {
    /** Set when a settings editor sub-page was opened from its list (see `useLeaveEditor`). */
    settingsEditorFromList?: boolean;
    /** Set when the social feed was opened from Settings (see `useLeaveSocial`). */
    socialFromSettings?: boolean;
  }
}
