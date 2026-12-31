// Adapted from T3 Code (apps/web/src/routes/_chat.settings.tsx, components/settings/SettingsSidebarNav.tsx,
// SettingsBreadcrumb.tsx), MIT — see NOTICE.
import { Outlet, useLocation } from "@tanstack/react-router";
import { ChevronsUpDownIcon, SearchIcon } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { APP_WINDOW_HEADER_CLASS, AppRouteModal, AppRouteModalClose } from "~/components/layout/AppRouteModal";
import { ArchivedBanner } from "~/components/boards/ArchivedBanner";
import { OfflineBanner } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "~/components/ui/menu";
import { useNotSetUpPages } from "~/components/setup/useSetupGuide";
import { SidebarContent, SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { afterScroll } from "~/hooks/useScrollSpy";
import { flashElement } from "~/lib/flashElement";
import { cn } from "~/lib/utils";
import { useHoldsDraft } from "~/lib/drafts";
import { useSuggestions } from "~/state/suggestions";
import { useManageAsks } from "~/state/queries";
import { useSettingsNav } from "~/state/ui";
import { StatusDot } from "./settingsLayout";
import { SettingsSearch } from "./SettingsSearch";
import type { SettingsIndexEntry } from "./settingsIndex.logic";
import { SETTINGS_PAGE_ICONS } from "./settingsIcons";
import {
  isEditorPath,
  isPageShown,
  isSettingsPage,
  pageOfPath,
  SETTINGS_GROUPS,
  settingsCrumbs,
  type SettingsPageId,
  settingsPage,
} from "./settingsNav.logic";
import { useLeaveWindow, useOpenSettings } from "./settingsNavigation";
import { useSettingsSetup } from "./useSettingsSetup";
import { type WaitingCounts, waitingCounts } from "./waiting.logic";

/** `/settings/<page>[/<editor>…]` → the page, and whether an editor sub-page is open. */
function useSettingsLocation(): { page: SettingsPageId | null; inEditor: boolean } {
  const pathname = useLocation({ select: (location) => location.pathname });
  return { page: pageOfPath(pathname), inEditor: isEditorPath(pathname) };
}

/** The headings and pages this setup has, as the sidebar and the phone's page picker list them. */
function useShownGroups() {
  const setup = useSettingsSetup();
  return SETTINGS_GROUPS.map((group) => ({
    label: group.label,
    pages: group.pages.filter((page) => isPageShown(page.id, setup)),
  }));
}

/** What waits on the user, by the page that answers it, which shows how much of it. */
function useWaitingCounts(): WaitingCounts {
  return waitingCounts({ suggestions: useSuggestions().data?.open ?? 0, asks: useManageAsks().length });
}

function CountBadge({ count, className }: { count: number; className?: string }) {
  return (
    <span
      aria-label={`${count} open`}
      className={cn(
        "rounded-full bg-info/15 light:bg-info/10 px-1.5 text-[10px] leading-4 font-medium text-info-foreground tabular-nums",
        className,
      )}
    >
      {count}
    </span>
  );
}

/**
 * Route component for `/settings`: the Settings window over the board, with the list of pages in a rail beside the
 * page. Closing it returns to the board as it was.
 */
export function SettingsShell() {
  const leave = useLeaveWindow();
  const { inEditor } = useSettingsLocation();
  useHoldsDraft(inEditor);
  return (
    <AppRouteModal label="Settings" onClosed={leave} backdropDismisses={!inEditor}>
      <div className="relative flex min-h-0 flex-1">
        <SettingsRail />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <OfflineBanner />
          <ArchivedBanner />
          <Outlet />
        </div>
      </div>
    </AppRouteModal>
  );
}

/**
 * The settings list, in a rail at the window's left: every page is one click away, under its heading. A search box
 * above it finds any setting and jumps to it. Below `md` it is a rail of the pages' icons, and below `sm` it is gone,
 * with the page picker in the header instead; searching then spreads it over the page, until a pick or its close
 * button.
 */
function SettingsRail() {
  const { page: current, inEditor } = useSettingsLocation();
  const groups = useShownGroups();
  const shownCount = groups.reduce((count, group) => count + group.pages.length, 0);
  const openSettings = useOpenSettings();
  const expanded = useSettingsNav((s) => s.searchOpen);
  const setExpanded = useSettingsNav((s) => s.setSearchOpen);
  const waiting = useWaitingCounts();
  const notSetUp = useNotSetUpPages();
  // The list is taller than a short window: keep the page being shown in view, also once the pages that wait on what
  // is set up have joined the list.
  const listRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (current) listRef.current?.querySelector(`[data-page="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current, shownCount]);
  // The window may close, or be left for a task, with the search still spread.
  useEffect(() => () => setExpanded(false), [setExpanded]);

  // Moving within a page replaces the entry, so Back doesn't step through everything picked on it.
  const go = (page: SettingsPageId) => {
    setExpanded(false);
    openSettings(page, { replace: page === current && !inEditor });
  };
  const openResult = (entry: SettingsIndexEntry) => {
    setExpanded(false);
    openSettings(entry.id, {
      replace: entry.page === current && !inEditor,
      // A section is a whole stretch of the page: scrolling to it says enough.
      highlight: entry.kind !== "section",
    });
  };

  return (
    <nav
      ref={listRef}
      aria-label="Settings"
      className={cn(
        "flex w-60 shrink-0 flex-col border-e bg-sidebar text-sidebar-foreground max-md:w-14",
        expanded ? "max-md:absolute max-md:inset-y-0 max-md:start-0 max-md:z-10 max-md:w-full" : "max-sm:hidden",
      )}
    >
      <SettingsSearch onOpen={openResult} expanded={expanded} onExpandedChange={setExpanded}>
        <SidebarContent className="overflow-x-hidden">
          {groups.map((group, index) => (
            <SidebarGroup key={group.label} className="pb-0 last:pb-3">
              <h2
                className={cn(
                  "m-0 px-(--sidebar-row-content-inset) pb-1 text-xs font-medium text-sidebar-faint-80",
                  index > 0 && "pt-4",
                  !expanded && "max-md:hidden",
                )}
              >
                {group.label}
              </h2>
              <SidebarMenu className={cn(index > 0 && !expanded && "max-md:mt-2 max-md:border-t max-md:pt-2")}>
                {group.pages.map((page) => {
                  const Icon = SETTINGS_PAGE_ICONS[page.id];
                  const here = page.id === current;
                  const count = waiting[page.id] ?? 0;
                  const marks = [count > 0 ? `${count} open` : null, notSetUp.has(page.id) ? "not set up yet" : null]
                    .filter(Boolean)
                    .join(", ");
                  return (
                    <SidebarMenuItem key={page.id} data-page={page.id}>
                      <SidebarMenuButton
                        isActive={here}
                        aria-current={here ? "page" : undefined}
                        // Where the names are hidden, this is what says what an icon and its dots mean.
                        title={marks ? `${page.label}: ${marks}` : page.label}
                        onClick={() => go(page.id)}
                      >
                        <Icon />
                        <span className={cn("truncate", !expanded && "max-md:sr-only")}>{page.label}</span>
                        {count > 0 ? (
                          <CountBadge count={count} className={cn("ms-auto", !expanded && "max-md:hidden")} />
                        ) : null}
                        {/* The rail of icons has no room for a number. */}
                        {count > 0 && !expanded ? (
                          <StatusDot
                            tone="info"
                            label={`${count} open`}
                            className="absolute top-1 right-1 size-1.5 md:hidden"
                          />
                        ) : null}
                        {notSetUp.has(page.id) ? (
                          <StatusDot
                            tone="warning"
                            label="Not set up yet"
                            className={cn(
                              count === 0 && "ms-auto",
                              !expanded && "max-md:absolute max-md:right-1 max-md:size-1.5",
                              // Under the count's dot where both are.
                              !expanded && (count > 0 ? "max-md:bottom-1" : "max-md:top-1"),
                            )}
                          />
                        ) : null}
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
          ))}
        </SidebarContent>
      </SettingsSearch>
    </nav>
  );
}

/** The page list and the search on a phone, where the rail has no room: they stand where the breadcrumb is. */
function PhonePagePicker({ page }: { page: SettingsPageId }) {
  const groups = useShownGroups();
  const openSettings = useOpenSettings();
  const setSearchOpen = useSettingsNav((s) => s.setSearchOpen);
  const label = settingsPage(page).label;
  const notSetUp = useNotSetUpPages();
  const waiting = useWaitingCounts();
  const waits = Object.keys(waiting).length > 0 ? "Some pages are waiting on you" : null;
  const unready = notSetUp.size > 0 ? "Some pages aren't set up yet" : null;
  // The button's own name stands for everything in it, so it says what the dots do.
  const name = [`Page: ${label}`, waits, unready].filter(Boolean).join(". ");
  return (
    // Room is left for the window's close button, which the longest page name with a dot would push out at 320 px.
    <div className="flex max-w-[calc(100%-2.5rem)] min-w-0 shrink-0 items-center gap-1 sm:hidden">
      <Menu>
        <MenuTrigger render={<Button variant="outline" size="sm" className="min-w-0 shrink" aria-label={name} />}>
          <span className="truncate">{label}</span>
          {waits ? <StatusDot tone="info" label={waits} /> : null}
          {unready ? <StatusDot tone="warning" label={unready} /> : null}
          <ChevronsUpDownIcon className="size-3.5 shrink-0 opacity-60" />
        </MenuTrigger>
        <MenuPopup align="start" className="min-w-52">
          <MenuRadioGroup value={page} onValueChange={(next) => isSettingsPage(next) && openSettings(next)}>
            {groups.map((group) => (
              <MenuGroup key={group.label}>
                <MenuGroupLabel>{group.label}</MenuGroupLabel>
                {group.pages.map((entry) => {
                  const count = waiting[entry.id] ?? 0;
                  return (
                    <MenuRadioItem key={entry.id} value={entry.id} closeOnClick>
                      {count > 0 || notSetUp.has(entry.id) ? (
                        <span className="flex items-center gap-2">
                          {entry.label}
                          {count > 0 ? <CountBadge count={count} /> : null}
                          {notSetUp.has(entry.id) ? <StatusDot tone="warning" label="Not set up yet" /> : null}
                        </span>
                      ) : (
                        entry.label
                      )}
                    </MenuRadioItem>
                  );
                })}
              </MenuGroup>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
      <Button size="icon-sm" variant="ghost-muted" aria-label="Search settings" onClick={() => setSearchOpen(true)}>
        <SearchIcon />
      </Button>
    </div>
  );
}

/**
 * The window's header: "Heading / Page[ / Editor]", the page's actions and the close button. On an editor the
 * page's crumb goes back to it. On a phone the page picker takes the place of the first two.
 */
export function SettingsTopBar({
  page,
  editor = null,
  actions,
}: {
  page: SettingsPageId;
  editor?: string | null;
  actions?: ReactNode;
}) {
  const openSettings = useOpenSettings();
  const crumbs = settingsCrumbs(page, editor);
  return (
    <header className={APP_WINDOW_HEADER_CLASS}>
      <PhonePagePicker page={page} />
      <nav aria-label="Settings breadcrumb" className="min-w-0">
        <ol className="m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm font-medium">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            const linksToPage = index === 1 && !last;
            return (
              // Keyed by place: a page may be named like its heading.
              <Fragment key={index === 0 ? "heading" : index === 1 ? "page" : "editor"}>
                {index > 0 ? (
                  <li aria-hidden className="shrink-0 text-faint-60 max-sm:hidden">
                    /
                  </li>
                ) : null}
                <li
                  aria-current={last ? "page" : undefined}
                  className={cn(
                    "min-w-0",
                    last ? "truncate text-foreground" : "shrink-0 text-muted-foreground",
                    index < 2 && "max-sm:hidden",
                  )}
                >
                  {linksToPage ? (
                    <button
                      type="button"
                      className="cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => openSettings(page)}
                    >
                      {crumb}
                    </button>
                  ) : (
                    crumb
                  )}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </nav>
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        {actions}
        <AppRouteModalClose />
      </div>
    </header>
  );
}

/** How long a scrolled-to target is kept in view while sections above it load and grow. */
const PIN_MS = 1500;

/**
 * Keeps `element` at the top of `area` while the content around it settles: sections fill in as their queries load,
 * which would push a target scrolled to early off the screen, or leave it short of the top. Settles after `PIN_MS`,
 * or as soon as the user scrolls; the returned function stops it without settling.
 */
function pinInView(area: HTMLElement, element: HTMLElement, onSettled: () => void): () => void {
  const content = area.firstElementChild;
  if (!content) {
    onSettled();
    return () => {};
  }
  // On every change: a no-op when it's in place, and it catches a first scroll cut short by a page still too short.
  const observer = new ResizeObserver(() => element.scrollIntoView({ block: "start" }));
  observer.observe(content);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const type of USER_SCROLL_EVENTS) area.removeEventListener(type, settle);
  };
  const settle = () => {
    stop();
    onSettled();
  };
  const timer = setTimeout(settle, PIN_MS);
  for (const type of USER_SCROLL_EVENTS) area.addEventListener(type, settle, { passive: true });
  return stop;
}
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** Frames (about 60 a second) to wait for a target to render, and for one in a page that is already loaded. */
const MAX_TRIES = 120;
const JUMP_TRIES = 20;

/**
 * The element for a target id, or when it isn't rendered (a row that only shows in some states: the issue import's
 * model with import off) the nearest one that is, by dropping trailing `.segment`s: the card, then the section.
 */
function nearestRendered(id: string): HTMLElement | null {
  for (let end = id.length; end > 0; end = id.lastIndexOf(".", end - 1)) {
    const element = document.getElementById(id.slice(0, end));
    if (element) return element;
  }
  return null;
}

// The scroll request last brought into view, so a page mounting later doesn't replay it. A request is only handled
// once a page finds its target: the page being left sees it first, and the page being opened must still act on it.
let handledScroll = 0;
/** How long a request waits for a page that has its target (the next page's data may still be loading). */
const SCROLL_REQUEST_TTL_MS = 3000;

/**
 * The page's scroll area. It brings a requested section or row into view once it has rendered (content may still be
 * loading). On first mount with nothing requested it honours the URL hash, so a reload lands where it was.
 */
export function SettingsScroller({
  children,
  className,
  fit = false,
}: {
  children: ReactNode;
  className?: string;
  /** The page is one card whose sides scroll by themselves where they fit side by side (`SplitCard`'s `panes`). */
  fit?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const target = useSettingsNav((s) => s.scrollTarget);
  // When this page opened. A request made before then is the page being opened at a target, while its sections are
  // still loading; one made after is a jump within a loaded page. (Kept per component rather than as a first-run
  // flag, so a StrictMode re-run of the effects doesn't count as a jump.)
  const [openedAt] = useState(() => Date.now());
  // Whether the URL hash (a reload, or a link from outside) has been brought into view.
  const hashDone = useRef(false);

  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    let id: string | null = null;
    let fromHash = false;
    if (target && target.nonce > handledScroll && Date.now() - target.at < SCROLL_REQUEST_TTL_MS) {
      id = target.id;
    } else if (!hashDone.current && window.location.hash.length > 1) {
      id = decodeURIComponent(window.location.hash.slice(1));
      fromHash = true;
    }
    if (!id) return;
    const nonce = target?.id === id && !fromHash ? target.nonce : null;
    if (isSettingsPage(id)) {
      // Every page's top is a page's target, so the page being left can't tell; the next one handles it too.
      area.scrollTo({ top: 0 });
      return;
    }
    const jump = !fromHash && target !== null && target.at >= openedAt;
    const smooth = jump && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A hash is never a jump, so it always gets the full wait.
    const limit = jump ? JUMP_TRIES : MAX_TRIES;
    let tries = 0;
    let frame = 0;
    let unpin = () => {};
    let cancelFlash = () => {};
    const attempt = () => {
      // Once the wait is up, a search pick settles for the nearest part of the page that is there. A jump within a
      // loaded page needn't wait for content to load, so it gives up sooner. A URL hash gets no fallback.
      const last = !fromHash && tries >= limit - 1;
      const element = last ? nearestRendered(id) : document.getElementById(id);
      if (element && area.contains(element)) {
        const handled = () => {
          hashDone.current = true;
          if (nonce !== null) handledScroll = Math.max(handledScroll, nonce);
        };
        // Already at the top of the view (or the scroll can't go further): no scroll, so no `scrollend` either.
        const moves = Math.abs(element.getBoundingClientRect().top - area.getBoundingClientRect().top) > 2;
        element.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
        // A smooth jump is flashed once it lands, so the mark isn't spent while the row is still travelling.
        // A target that isn't rendered lands on a larger part of the page, which isn't worth marking.
        const flash = () => {
          if (target?.highlight && !fromHash && element.id === id) flashElement(element, "settings-flash");
        };
        if (smooth && moves) cancelFlash = afterScroll(area, flash);
        else flash();
        // A page that just opened is still loading what sits above and below the target, so it stays pinned until
        // that settles, and only then counts as handled: if this effect is cleaned up first (a remount), the next
        // run picks the request up again. A jump within a loaded page needs no pin, and a pin would cut its smooth
        // scroll short.
        if (jump) handled();
        else unpin = pinInView(area, element, handled);
        return;
      }
      // Give loading content about two seconds to render the target.
      if (++tries < limit) frame = requestAnimationFrame(attempt);
    };
    attempt();
    return () => {
      cancelAnimationFrame(frame);
      unpin();
      cancelFlash();
    };
  }, [target, openedAt]);

  return (
    // Opaque, with the grain scrolling along (bg-local), so Chromium scrolls it on the compositor, as the board's
    // scroller does. Over the main area's background it repainted the whole screen on every scroll frame.
    <div
      ref={ref}
      data-settings-scroller=""
      className={cn(
        "min-h-0 flex-1 overflow-y-auto bg-background surface-grain bg-local",
        fit && "[container-type:size]",
        className,
      )}
    >
      <div className={cn("mx-auto w-full max-w-4xl space-y-8 px-4 pt-4 pb-24 sm:px-6", fit && "@min-[51rem]:pb-4")}>
        {children}
      </div>
    </div>
  );
}
