import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
  type ParsedLocation,
} from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import {
  BoardFilterParams,
  parseProjectScope,
  SAIL_ALL_RUNS,
  SetupFrom,
  SetupSet,
  type TaskDetail,
} from "@repo/contracts";
import { z } from "zod";
import { resolveTaskNumber } from "./components/board/taskNumberLink.logic.ts";
import { RunHistorySearch } from "./components/sail/runHistory.logic.ts";
import { AppFrame } from "./components/layout/AppFrame.tsx";
import { lazyPages, SocialFeedFailed, windowWithoutPage } from "./components/layout/lazyPage.tsx";
import { boardBase, withoutBoard } from "./lib/boardAddress.ts";
import {
  boardSnapshotMotion,
  holdUrlWrites,
  installUrlHold,
  prepareBoardTransition,
  snapshotMotionSupported,
} from "./lib/boardMotion.ts";
import { isMobileNow } from "./hooks/useMediaQuery.ts";
import { api } from "./lib/api.ts";
import { panelTransitionType } from "./lib/boardMotion.logic.ts";
import {
  automationOfTarget,
  FIRST_SETTINGS_PAGE,
  movedSettingsPath,
  providerOfTarget,
  settingsRedirect,
} from "./components/settings/shell/settingsNav.logic.ts";
import { type GuidePlace, isGuidePlace } from "./components/setup/setup.logic.ts";
import { parseStatsPeriod } from "./components/stats/stats.logic.ts";
import { loadStats } from "./state/queries.ts";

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

// Only the board loads at the start. The windows over it are scripts of their own, run when first opened: they are
// fetched before that, once the page is idle (lib/idlePreload.ts), so opening one waits for no network.
// All but the setup guide, which most people open once.
const SettingsWithoutPage = windowWithoutPage("Settings");
const StatsWithoutPage = windowWithoutPage("Stats");
const GuideWithoutPage = windowWithoutPage("Setup guide");
const settingsPart = lazyPages(() => import("./components/settings/settingsWindow.ts"), SettingsWithoutPage);
const statsPart = lazyPages(() => import("./components/stats/StatsPage.tsx"), StatsWithoutPage);
const guidePart = lazyPages(() => import("./components/setup/GuideWindow.tsx"), GuideWithoutPage);
const socialPart = lazyPages(() => import("./components/social/SocialFeedPage.tsx"), SocialFeedFailed);

/** `main.tsx` passes the query client in, for a route that starts a read before its page is drawn. */
const rootRoute = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: () => <Outlet /> });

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
 * `?project=` on every settings route: the project the Projects page shows (the first without one),
 * the run history's project filter, and on an old link from when every page had the picker, the project whose
 * row it meant.
 */
const SettingsProjectSearch = z.object({ project: z.string().min(1).optional().catch(undefined) });
/** The settings pages' search: the project, the provider the Providers page edits, or the automation Sail shows. */
const SettingsPageSearch = SettingsProjectSearch.extend({
  provider: z.string().optional(),
  automation: z.string().optional(),
  /** `FIRST_RUN_FROM` from the desktop's first run (settings/boards/OldBoards.tsx). */
  from: z.string().optional(),
});

// `recipe`: one of AUTOMATION_RECIPES, opened like a file someone shared.
const ImportSearch = z.object({ recipe: z.string().optional() });

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/settings",
  validateSearch: (search) => SettingsProjectSearch.parse(search),
  component: settingsPart((script) => script.SettingsShell),
  pendingComponent: SettingsWithoutPage,
});

const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/settings/$page", params: { page: FIRST_SETTINGS_PAGE }, replace: true });
  },
});

export const settingsPageRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "$page",
  validateSearch: (search) => SettingsPageSearch.parse(search),
  // A link from before a setting moved (`/settings/board#board.desktop`, `/settings/integrations#integrations.fleet`)
  // goes to the page it is on now, with the setting as its hash and the provider or automation it selects.
  beforeLoad: ({ params, search, location }) => {
    const { project } = search;
    const now = settingsRedirect(params.page, decodeURIComponent(location.hash.replace(/^#/, "")), project);
    if (!now) return;
    const { page, anchor } = now;
    if (now.runs) {
      throw redirect({
        to: "/settings/automations/runs/$automation",
        params: { automation: SAIL_ALL_RUNS },
        search: project ? { project } : {},
        hash: anchor ?? "",
        replace: true,
      });
    }
    const provider = search.provider ?? providerOfTarget(anchor);
    const automation = search.automation ?? automationOfTarget(anchor);
    throw redirect({
      to: "/settings/$page",
      params: { page },
      search: {
        ...(project ? { project } : {}),
        ...(provider ? { provider } : automation ? { automation } : {}),
        ...(search.from ? { from: search.from } : {}),
      },
      hash: anchor ?? "",
      replace: true,
    });
  },
  component: settingsPart((script) => script.SettingsPage),
});

/** The sub-pages' addresses from when Sail and Projects were pages with others under them, wherever they are now. */
const movedPathRoutes = (["sail", "project"] as const).map((old) =>
  createRoute({
    getParentRoute: () => settingsRoute,
    path: `${old}/$`,
    beforeLoad: ({ params, search, location }) => {
      // oxlint-disable-next-line no-underscore-dangle -- the router's name for what `$` matched
      const path: string = `/settings/${movedSettingsPath(`${old}/${params._splat ?? ""}`)}`;
      throw redirect({ to: path, search, hash: location.hash, replace: true });
    },
  }),
);

// The agents' social network's feed, reached only from the hidden section in Settings (docs/features/social.md).
const socialRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/social",
  component: socialPart((script) => script.SocialFeedPage),
});

/** `?project=` (project ids, comma-separated; none is the whole board) and `?weeks=` (4, 12 or 52) on the stats page. */
const StatsSearch = z.object({
  project: z.string().min(1).optional().catch(undefined),
  weeks: z.unknown().optional().transform(parseStatsPeriod),
});

const statsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/stats",
  validateSearch: (search) => StatsSearch.parse(search),
  // Only on opening: the page itself reads another period or project when one is picked.
  loaderDeps: ({ search }) => ({ weeks: search.weeks, project: search.project }),
  loader: ({ cause, context, deps }) => {
    if (cause === "enter") loadStats(context.queryClient, deps.weeks, parseProjectScope(deps.project));
  },
  component: statsPart((script) => script.StatsPage),
  pendingComponent: StatsWithoutPage,
});

/**
 * `?step=` is where the guide is (a step, or its end; without it, the first question). `?from=` is where one step was
 * opened from on its own, the last one first to go back to. `?set=` is what was picked on Sail's step, not switched on yet.
 */
const SetupSearch = z.object({
  step: z.custom<GuidePlace>(isGuidePlace).optional().catch(undefined),
  from: z.array(SetupFrom).optional().catch(undefined),
  set: SetupSet.optional().catch(undefined),
});

const setupRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/setup",
  validateSearch: (search) => SetupSearch.parse(search),
  component: guidePart((script) => script.GuideWindow),
  pendingComponent: GuideWithoutPage,
});

export const cardEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "appearance/card",
  component: settingsPart((script) => script.CardEditorPage),
});

// Editors are sub-pages; "new" stands for one not saved yet.
// A static path wins over `$customId`, so "import" never reads as an automation's id.
export const customAutomationImportRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations/custom/import",
  validateSearch: (search) => ImportSearch.parse(search),
  component: settingsPart((script) => script.CustomAutomationImportPage),
});

export const customAutomationEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations/custom/$customId",
  component: settingsPart((script) => script.CustomAutomationEditorPage),
});

export const automationRequestRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations/custom/$customId/review",
  component: settingsPart((script) => script.AutomationRequestPage),
});

// The run history's address, which opens its window over Automations: an automation's runs, or every automation's with
// `all`; the filters are search params.
export const sailRunsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations/runs/$automation",
  validateSearch: (search) => RunHistorySearch.parse(search),
  component: settingsPart((script) => script.OpenRunsWindow),
});

export const ruleEditorRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "automations/recurring/$ruleId",
  validateSearch: (search) => SettingsProjectSearch.parse(search),
  component: settingsPart((script) => script.RuleEditorPage),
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
    isMobileNow(),
  );
}

// Before the router creates its history, which must find the held methods as the browser's own (installUrlHold).
if (snapshotMotionSupported()) installUrlHold();

export const router = createRouter({
  // oxlint-disable-next-line typescript/no-non-null-assertion -- RouterProvider passes the real one (main.tsx)
  context: { queryClient: undefined! },
  // A board other than the server's first one is at `/b/<name>/` (lib/boardAddress.ts); routes and links are written without it.
  basepath: boardBase() || "/",
  rewrite: boardBase() ? withoutBoard : undefined,
  routeTree: rootRoute.addChildren([
    appRoute.addChildren([
      boardRoute,
      socialRoute,
      statsRoute,
      setupRoute,
      settingsRoute.addChildren([
        settingsIndexRoute,
        settingsPageRoute,
        cardEditorRoute,
        customAutomationImportRoute,
        customAutomationEditorRoute,
        automationRequestRoute,
        sailRunsRoute,
        ruleEditorRoute,
        ...movedPathRoutes,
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
