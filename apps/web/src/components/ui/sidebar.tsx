// Adapted from T3 Code (MIT) — see NOTICE.
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cva, type VariantProps } from "class-variance-authority";
import { PanelLeftCloseIcon, PanelLeftIcon, PanelLeftOpenIcon } from "lucide-react";
import * as React from "react";
import { flushSync } from "react-dom";
import { type SidebarMotion, sidebarSnapshotMotion, startSidebarTransition } from "~/lib/boardMotion";
import { chosenWidth, sidebarDragStart } from "~/hooks/resizeWidth.logic";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { Input, type InputProps } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useResizeDrag } from "~/hooks/useResizeDrag";
import { useIsMobile } from "~/hooks/useMediaQuery";
import { finishSlides, slideDuration, slideOffset, slidesOn, startReveal, startSlide } from "~/lib/slide";
import { gapStartWidth, slideStartOffset } from "~/lib/slide.logic";
import { readStoredNumber, writeStoredNumber } from "~/lib/storage";
import {
  DEFAULT_SIDEBAR_SIZING,
  resolveSidebarState,
  type ResponsiveSidebarState,
  type SidebarSize,
  type SidebarSizing,
  sizeAtWidth,
  toggleHidden,
  toggleSize,
  withSize,
} from "./sidebarState";

const SIDEBAR_WIDTH = "16rem";
const SIDEBAR_WIDTH_MOBILE = "calc(100vw - var(--spacing(3)))";
/** As wide as a Mac's traffic lights, which are over it, so that its edge doesn't run through them. */
const SIDEBAR_WIDTH_ICON = "max(3rem, var(--workspace-native-controls-start, 0px))";
const SIDEBAR_RESIZE_DEFAULT_MIN_WIDTH = 208;

type SidebarContextProps = {
  state: ResponsiveSidebarState;
  size: SidebarSize;
  /** Whether it shows at all on a computer, in full or as the rail. */
  open: boolean;
  /** The sidebar draws its rail: at that size, or hidden and coming back at it. Never on a phone. */
  rail: boolean;
  /** Whether it has a rail to shrink to. */
  hasRail: boolean;
  setSize: (size: SidebarSize) => void;
  /** Changes the size under a drag of the edge: at once, without motion. `shown` is what a hidden one comes back as. */
  snapTo: (size: SidebarSize, shown?: SidebarSizing["shown"]) => void;
  /** Set while the edge is dragged; the button and the shortcuts then do nothing. */
  draggingRef: React.RefObject<boolean>;
  /** The last size came from a drag, so nothing slides to it. */
  snappedRef: React.RefObject<boolean>;
  openMobile: boolean;
  mobileSheetMounted: boolean;
  setMobileSheetElement: (element: HTMLDivElement | null) => void;
  setOpenMobile: (open: boolean) => void;
  isMobile: boolean;
  /** Between full and the rail; from hidden, back to what it was. On a phone, the sheet. */
  toggleSidebar: () => void;
  /** Hides it, or brings it back. */
  toggleSidebarHidden: () => void;
};

type SidebarResizableOptions = {
  maxWidth?: number;
  minWidth?: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    /** What is drawn on top of either width, beside a phone's notch. */
    notch: number;
    rail: HTMLButtonElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey?: string;
};

type SidebarResolvedResizableOptions = {
  maxWidth: number;
  minWidth: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    /** What is drawn on top of either width, beside a phone's notch. */
    notch: number;
    rail: HTMLButtonElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey: string | null;
};

type SidebarInstanceContextProps = {
  resizable: SidebarResolvedResizableOptions | null;
  side: "left" | "right";
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);
const SidebarInstanceContext = React.createContext<SidebarInstanceContextProps | null>(null);

function useSidebar() {
  const context = React.use(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }

  return context;
}

/**
 * Slides the sidebar in or out with the main area making room at the same time (see `lib/slide.ts`): the gap beside
 * it is the room, the container the mover. The container keeps its width, so its contents never re-wrap. Between full
 * and the rail it stays where it is and its right edge moves, over contents already laid out at their new width.
 */
function useSidebarSlide(sidebarRef: React.RefObject<HTMLElement | null>, side: "left" | "right") {
  const { size, snappedRef } = useSidebar();
  const previousSize = React.useRef(size);
  React.useLayoutEffect(() => {
    const previous = previousSize.current;
    if (previous === size) return;
    previousSize.current = size;
    if (snappedRef.current) return;
    const sidebar = sidebarRef.current;
    // Over the board with snapshot motion, a View Transition moves the sidebar and the board (setSize, index.css).
    const duration = sidebarSnapshotMotion() ? 0 : slideDuration();
    if (!sidebar || duration === 0) return;
    const container = sidebar.querySelector<HTMLElement>("[data-slot='sidebar-container']");
    const inner = sidebar.querySelector<HTMLElement>("[data-slot='sidebar-inner']");
    const gap = sidebar.querySelector<HTMLElement>("[data-slot='sidebar-gap']");
    if (!container || !inner || !gap) return;
    const sliding = slidesOn(container, gap).length > 0;
    if (size !== "hidden" && previous !== "hidden") {
      // The classes have already given it its new width, unless a slide still holds the old one.
      const from = sliding ? gap.getBoundingClientRect().width : widthOf(container, previous);
      startReveal({ box: container, content: inner, room: gap, from, to: widthOf(container, size), duration });
      return;
    }
    const opening = size !== "hidden";
    // The container's class has already moved it to its new place; the slide starts it from where it was.
    const current = sliding ? slideOffset(container) : 0;
    const width = container.offsetWidth;
    const from = slideStartOffset({ current, width, opening, side });
    startSlide({
      mover: container,
      room: gap,
      from,
      to: 0,
      roomFrom: gapStartWidth({ from, width, opening }),
      roomTo: opening ? width : 0,
      width,
      duration,
    });
  }, [size, side, snappedRef, sidebarRef]);
}

/** The width the sidebar has at a size, whatever it is drawn at now. */
function widthOf(container: HTMLElement, size: "full" | "rail"): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden";
  // The rail's is in rem, which the interface font size sets.
  probe.style.width = `calc(${size === "rail" ? "var(--sidebar-width-icon)" : "min(var(--sidebar-width), var(--sidebar-max, 100vw))"} + env(safe-area-inset-left))`;
  container.append(probe);
  const width = probe.offsetWidth;
  probe.remove();
  return width;
}

/** The part of the sidebar's width that is a phone's notch: on top of `--sidebar-width`, and no part of what is saved. */
function notchOf(container: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(container.firstElementChild ?? container).paddingLeft) || 0;
}

/** The button that brings a hidden sidebar back, in the top bar; null while the sidebar shows. */
function topBarSidebarTrigger(): HTMLElement | null {
  const triggers = document.querySelectorAll<HTMLElement>("[data-sidebar='trigger']");
  return [...triggers].find((trigger) => !trigger.closest("[data-slot='sidebar-container']")) ?? null;
}

function sidebarMotion(from: SidebarSize, to: SidebarSize): SidebarMotion {
  if (from !== "hidden" && to !== "hidden") return to === "full" ? "from-rail" : "to-rail";
  return to === "hidden" ? "close" : "open";
}

function SidebarProvider({
  sizing: sizingProp,
  onSizingChange,
  hasRail = false,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  /** The size, for a caller that keeps it. */
  sizing?: SidebarSizing;
  onSizingChange?: (sizing: SidebarSizing) => void;
  hasRail?: boolean;
}) {
  const isMobile = useIsMobile();
  const [openMobile, setOpenMobile] = React.useState(false);
  const [mobileSheetMounted, setMobileSheetMounted] = React.useState(false);
  const setMobileSheetElement = React.useCallback((element: HTMLDivElement | null) => {
    setMobileSheetMounted(element !== null);
  }, []);

  const [ownSizing, setOwnSizing] = React.useState(DEFAULT_SIDEBAR_SIZING);
  const sizing = sizingProp ?? ownSizing;
  const { size, shown } = sizing;
  const draggingRef = React.useRef(false);
  const snappedRef = React.useRef(false);
  const apply = onSizingChange ?? setOwnSizing;
  // With snapshot motion the change applies only once the transition has captured the old state, a frame or more
  // later: a second toggle before then starts from the state the first one asked for, not the stale `sizing`.
  const pending = React.useRef<SidebarSizing | null>(null);
  const change = React.useCallback(
    (update: (current: SidebarSizing) => SidebarSizing) => {
      if (draggingRef.current) return;
      const current = pending.current ?? sizing;
      const next = update(current);
      if (next.size === current.size) return;
      pending.current = next;
      const commit = () => {
        // A skipped transition still applies its change first; it must not clear the newer request.
        if (pending.current === next) pending.current = null;
        snappedRef.current = false;
        apply(next);
      };
      if (!startSidebarTransition(sidebarMotion(current.size, next.size), () => flushSync(commit))) commit();
    },
    [apply, sizing],
  );
  const setSize = React.useCallback((to: SidebarSize) => change((current) => withSize(current, to)), [change]);
  const snapTo = React.useCallback(
    (to: SidebarSize, back?: SidebarSizing["shown"]) => {
      snappedRef.current = true;
      apply({ ...withSize(sizing, to), ...(back ? { shown: back } : {}) });
    },
    [apply, sizing],
  );
  const toggleSidebar = React.useCallback(() => {
    if (isMobile) setOpenMobile((value) => !value);
    else change((current) => toggleSize(current, hasRail));
  }, [isMobile, change, hasRail]);
  const toggleSidebarHidden = React.useCallback(() => {
    if (isMobile) setOpenMobile((value) => !value);
    else change(toggleHidden);
  }, [isMobile, change]);

  // We add a state so that we can do data-state="expanded" or "collapsed".
  // This makes it easier to style the sidebar with Tailwind classes.
  const state = resolveSidebarState({ isMobile, size, openMobile });

  const contextValue = React.useMemo<SidebarContextProps>(
    () => ({
      isMobile,
      size,
      open: size !== "hidden",
      rail: !isMobile && shown === "rail",
      hasRail,
      setSize,
      snapTo,
      draggingRef,
      snappedRef,
      openMobile,
      mobileSheetMounted,
      setMobileSheetElement,
      setOpenMobile,
      state,
      toggleSidebar,
      toggleSidebarHidden,
    }),
    [
      state,
      size,
      shown,
      hasRail,
      setSize,
      snapTo,
      isMobile,
      openMobile,
      mobileSheetMounted,
      setMobileSheetElement,
      toggleSidebar,
      toggleSidebarHidden,
    ],
  );

  return (
    <SidebarContext value={contextValue}>
      <div
        // Inset layouts opt into bg-sidebar through className.
        className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
        data-sidebar-state={state}
        data-slot="sidebar-wrapper"
        style={
          {
            "--sidebar-width": SIDEBAR_WIDTH,
            "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
            ...style,
          } as React.CSSProperties
        }
        {...props}
      >
        {children}
      </div>
    </SidebarContext>
  );
}

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  resizable = false,
  className,
  inert,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  /** "none" stays as it is; otherwise the provider's size rules. */
  collapsible?: "offcanvas" | "none";
  resizable?: boolean | SidebarResizableOptions;
}) {
  const { isMobile, state, size, rail, openMobile, setOpenMobile, setMobileSheetElement } = useSidebar();
  const sidebarRef = React.useRef<HTMLDivElement>(null);
  useSidebarSlide(sidebarRef, side);
  // Hidden, the sidebar is inert: focus left in it goes to the button that brings it back.
  React.useLayoutEffect(() => {
    if (size === "hidden" && sidebarRef.current?.contains(document.activeElement)) topBarSidebarTrigger()?.focus();
  }, [size]);
  const resolvedResizable = React.useMemo<SidebarResolvedResizableOptions | null>(() => {
    if (isMobile || collapsible === "none" || !resizable) {
      return null;
    }

    const options = typeof resizable === "boolean" ? {} : resizable;
    return {
      maxWidth: options.maxWidth ?? Number.POSITIVE_INFINITY,
      minWidth: options.minWidth ?? SIDEBAR_RESIZE_DEFAULT_MIN_WIDTH,
      storageKey: options.storageKey ?? null,
      ...(options.onResize ? { onResize: options.onResize } : {}),
      ...(options.shouldAcceptWidth ? { shouldAcceptWidth: options.shouldAcceptWidth } : {}),
    };
  }, [collapsible, isMobile, resizable]);
  const instanceContextValue = React.useMemo<SidebarInstanceContextProps>(
    () => ({ side, resizable: resolvedResizable }),
    [resolvedResizable, side],
  );

  if (collapsible === "none") {
    return (
      <SidebarInstanceContext value={instanceContextValue}>
        <div
          className={cn(
            "flex h-full w-(--sidebar-width) flex-col bg-sidebar surface-grain text-sidebar-foreground",
            className,
          )}
          data-slot="sidebar"
          inert={inert}
          {...props}
        >
          {children}
        </div>
      </SidebarInstanceContext>
    );
  }

  if (isMobile) {
    return (
      <SidebarInstanceContext value={instanceContextValue}>
        <Sheet onOpenChange={setOpenMobile} open={openMobile}>
          <SheetPopup
            ref={setMobileSheetElement}
            className={cn("w-(--sidebar-width) max-w-none bg-sidebar surface-grain text-sidebar-foreground", className)}
            data-mobile="true"
            data-sidebar="sidebar"
            data-slot="sidebar"
            showCloseButton={false}
            side={side}
            style={
              {
                "--sidebar-width": SIDEBAR_WIDTH_MOBILE,
              } as React.CSSProperties
            }
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Sidebar</SheetTitle>
              <SheetDescription>Displays the mobile sidebar.</SheetDescription>
            </SheetHeader>
            <div className="flex h-full w-full flex-col" inert={inert} {...props}>
              {children}
            </div>
          </SheetPopup>
        </Sheet>
      </SidebarInstanceContext>
    );
  }

  return (
    <SidebarInstanceContext value={instanceContextValue}>
      <div
        className="group peer hidden text-sidebar-foreground md:block"
        ref={sidebarRef}
        data-collapsible={{ full: "", rail: "icon", hidden: "offcanvas" }[size]}
        // Also while hidden, so it keeps its width as it slides away and back.
        data-rail={rail || undefined}
        data-side={side}
        data-slot="sidebar"
        data-state={state}
        data-variant={variant}
      >
        {/* This is what handles the sidebar gap on desktop */}
        <div
          className={cn(
            // useSidebarSlide animates the width, in step with the container's slide.
            "relative w-[calc(min(var(--sidebar-width),var(--sidebar-max,100vw))+env(safe-area-inset-left))] bg-transparent",
            "group-data-[collapsible=offcanvas]:w-0",
            "group-data-[side=right]:rotate-180",
            variant === "floating" || variant === "inset"
              ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
              : "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+env(safe-area-inset-left))]",
          )}
          data-slot="sidebar-gap"
        />
        <div
          className={cn(
            "fixed inset-y-0 z-10 hidden h-svh w-[calc(min(var(--sidebar-width),var(--sidebar-max,100vw))+env(safe-area-inset-left))] group-data-rail:w-[calc(var(--sidebar-width-icon)+env(safe-area-inset-left))] md:flex",
            // Moves with a translate, so its contents keep their full width; useSidebarSlide animates the move.
            side === "left"
              ? "left-0 group-data-[collapsible=offcanvas]:-translate-x-full"
              : "right-0 group-data-[collapsible=offcanvas]:translate-x-full",
            // Adjust the padding for floating and inset variants.
            variant === "floating" || variant === "inset"
              ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
              : "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+env(safe-area-inset-left))] group-data-[side=left]:border-r group-data-[side=right]:border-l",
            className,
          )}
          data-slot="sidebar-container"
          inert={inert || size === "hidden"}
          {...props}
        >
          <div
            className="flex h-full w-full flex-col bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] surface-grain group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:border group-data-[variant=floating]:border-sidebar-border group-data-[variant=floating]:shadow-sm/5"
            data-sidebar="sidebar"
            data-slot="sidebar-inner"
          >
            {children}
          </div>
        </div>
      </div>
    </SidebarInstanceContext>
  );
}

function SidebarTrigger({ className, onClick, ...props }: React.ComponentProps<typeof Button>) {
  const { toggleSidebar, state, rail, open } = useSidebar();
  const expanded = state === "expanded";
  const Icon = expanded ? PanelLeftCloseIcon : rail && open ? PanelLeftOpenIcon : PanelLeftIcon;

  return (
    <Button
      className={className}
      data-sidebar="trigger"
      data-slot="sidebar-trigger"
      aria-pressed={expanded}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      size="icon"
      variant="ghost"
      {...props}
    >
      <Icon className="size-4" />
      <span className="sr-only">Toggle Sidebar</span>
    </Button>
  );
}

function clampSidebarWidth(width: number, options: SidebarResolvedResizableOptions): number {
  return Math.max(options.minWidth, Math.min(width, options.maxWidth));
}

function SidebarRail({
  className,
  onClick,
  onPointerCancel,
  onLostPointerCapture,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  ...props
}: React.ComponentProps<"button">) {
  const { size, open, rail: isRail, hasRail, toggleSidebar, snapTo, draggingRef } = useSidebar();
  const latestSnapTo = React.useRef(snapTo);
  const sidebarInstance = React.use(SidebarInstanceContext);
  const railRef = React.useRef<HTMLButtonElement | null>(null);
  const suppressClickRef = React.useRef(false);
  const resolvedResizable = sidebarInstance?.resizable ?? null;
  const latestResizable = React.useRef(resolvedResizable);
  const canResize = resolvedResizable !== null && open;
  const railLabel = canResize ? "Resize Sidebar" : "Toggle Sidebar";
  const railTitle = canResize
    ? size === "rail"
      ? "Drag or click to widen the sidebar"
      : "Drag to resize sidebar"
    : "Toggle Sidebar";
  const resize = useResizeDrag<HTMLButtonElement>((event) => {
    if (!resolvedResizable || !open) return null;
    const rail = event.currentTarget;
    const wrapper = rail.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
    const sidebarRoot = rail.closest<HTMLElement>("[data-slot='sidebar']");
    const sidebarContainer = sidebarRoot?.querySelector<HTMLElement>("[data-slot='sidebar-container']");
    if (!wrapper || !sidebarRoot || !sidebarContainer) return null;

    const side = sidebarInstance?.side ?? "left";
    let dragSize = size;
    // The drag is in what --sidebar-width holds, without the notch; only what is drawn has it added.
    const notch = notchOf(sidebarContainer);
    const railWidth = widthOf(sidebarContainer, "rail") - notch;
    const shownBefore = isRail ? "rail" : "full";
    // A slide still running would hold the gap's width against the drag.
    finishSlides();
    let width = sidebarDragStart(sidebarContainer.getBoundingClientRect().width, notch);
    if (size === "full") width = clampSidebarWidth(width, resolvedResizable);
    const startWidth = width;
    suppressClickRef.current = false;
    draggingRef.current = true;
    // Drag frames write width to the gap and container only. Changing the
    // inherited --sidebar-width on the wrapper restyles the whole app, so it is
    // written once when the drag commits.
    const gap = sidebarRoot.querySelector<HTMLElement>("[data-slot='sidebar-gap']");
    const widthTargets = [gap, sidebarContainer].filter((element): element is HTMLElement => element !== null);
    const setTargetWidth = (value: number) => {
      widthTargets.forEach((element) => {
        element.style.setProperty("width", `${value + notch}px`);
      });
    };
    setTargetWidth(width);

    return {
      width,
      edge: side === "left" ? "right" : "left",
      resize(value) {
        const options = latestResizable.current;
        if (!options) return width;
        // Dragged narrow it snaps to the rail and then away, and back again on the way out.
        const target = hasRail ? sizeAtWidth(value, options.minWidth, railWidth) : "full";
        if (target !== dragSize) {
          dragSize = target;
          latestSnapTo.current(target);
        }
        if (target !== "full") {
          width = railWidth;
          setTargetWidth(railWidth);
          if (target === "hidden") gap?.style.setProperty("width", "0px");
          return width;
        }
        const nextWidth = clampSidebarWidth(value, options);
        const accepted =
          options.shouldAcceptWidth?.({
            currentWidth: width,
            nextWidth,
            notch,
            rail,
            side,
            sidebarRoot,
            wrapper,
          }) ?? true;
        if (accepted) {
          setTargetWidth(nextWidth);
          width = nextWidth;
        }
        return width;
      },
      finish(finalWidth, moved) {
        suppressClickRef.current = moved;
        // It crossed the rail on its way out, but comes back as it was before the drag.
        if (dragSize === "hidden") latestSnapTo.current("hidden", shownBefore);
        if (dragSize !== "full") return;
        const chosen = chosenWidth(startWidth, finalWidth, moved);
        if (chosen === null) return;
        wrapper.style.setProperty("--sidebar-width", `${chosen}px`);
        const options = latestResizable.current;
        if (options?.storageKey) writeStoredNumber(options.storageKey, chosen);
        options?.onResize?.(chosen);
      },
      cleanup() {
        draggingRef.current = false;
        widthTargets.forEach((element) => {
          element.style.removeProperty("width");
        });
      },
    };
  });
  const refreshResize = resize.refresh;
  React.useLayoutEffect(() => {
    latestResizable.current = resolvedResizable;
    latestSnapTo.current = snapTo;
    // Bounds follow the window; keep an active drag's inline width inside them.
    refreshResize();
  }, [resolvedResizable, snapTo, refreshResize]);

  const handleClick = React.useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      onClick?.(event);
      if (event.defaultPrevented) return;
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        event.preventDefault();
        return;
      }
      if (resolvedResizable && size === "full") {
        event.preventDefault();
        return;
      }
      toggleSidebar();
    },
    [onClick, size, resolvedResizable, toggleSidebar],
  );

  React.useLayoutEffect(() => {
    if (!resolvedResizable?.storageKey || typeof window === "undefined") return;
    const rail = railRef.current;
    if (!rail) return;
    const wrapper = rail.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
    if (!wrapper) return;

    const storedWidth = readStoredNumber(resolvedResizable.storageKey);
    if (storedWidth === null) return;
    const clampedWidth = clampSidebarWidth(storedWidth, resolvedResizable);
    // Hydrate the CSS variable before the browser paints so a restored sidebar
    // never flashes at the default width first.
    wrapper.style.setProperty("--sidebar-width", `${clampedWidth}px`);
    resolvedResizable.onResize?.(clampedWidth);
  }, [resolvedResizable]);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            aria-label={railLabel}
            className={cn(
              /* disable pointer events only when offcanvas sidebar is collapsed, that's when the rail sits over the native scrollbar on windows and linux. icon mode stays fully clickable. */
              "-translate-x-1/2 group-data-[side=left]:-right-4 absolute inset-y-0 z-20 hidden w-4 after:absolute after:inset-y-0 after:left-1/2 after:w-[2px] hover:after:bg-sidebar-border group-data-[side=right]:left-0 sm:flex [[data-collapsible=offcanvas][data-state=collapsed]_&]:pointer-events-none",
              "in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize",
              "[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
              "group-data-[collapsible=offcanvas]:translate-x-0 hover:group-data-[collapsible=offcanvas]:bg-sidebar group-data-[collapsible=offcanvas]:after:left-full",
              "[[data-side=left][data-collapsible=offcanvas]_&]:-right-2",
              "[[data-side=right][data-collapsible=offcanvas]_&]:-left-2",
              className,
            )}
            data-sidebar="rail"
            data-slot="sidebar-rail"
            onClick={handleClick}
            onLostPointerCapture={(event) => {
              onLostPointerCapture?.(event);
              if (!event.defaultPrevented) resize.onLostPointerCapture(event);
            }}
            onPointerCancel={(event) => {
              onPointerCancel?.(event);
              if (!event.defaultPrevented) resize.onPointerCancel(event);
            }}
            onPointerDown={(event) => {
              onPointerDown?.(event);
              if (!event.defaultPrevented) resize.onPointerDown(event);
            }}
            onPointerMove={(event) => {
              onPointerMove?.(event);
              if (!event.defaultPrevented) resize.onPointerMove(event);
            }}
            onPointerUp={(event) => {
              onPointerUp?.(event);
              if (!event.defaultPrevented) resize.onPointerUp(event);
            }}
            ref={railRef}
            tabIndex={-1}
            type="button"
            {...props}
          />
        }
      />
      <TooltipPopup side="right">{railTitle}</TooltipPopup>
    </Tooltip>
  );
}

/** A bare search or rename field that sits in a row of sidebar chrome. */
function SidebarInput({ className, ...props }: Omit<InputProps, "unstyled" | "variant">) {
  return (
    <Input
      className={cn(
        "[&_[data-slot=input]]:h-auto [&_[data-slot=input]]:p-0 [&_[data-slot=input]]:font-medium [&_[data-slot=input]]:text-sidebar-foreground [&_[data-slot=input]]:text-sm [&_[data-slot=input]]:leading-normal [&_[data-slot=input]]:placeholder:text-sidebar-muted-foreground",
        className,
      )}
      unstyled
      {...props}
    />
  );
}

function SidebarInset({ className, ...props }: React.ComponentProps<"main">) {
  return (
    <main
      className={cn(
        "relative flex min-w-0 w-full flex-1 flex-col bg-background surface-grain",
        "md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ms-2 md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:ms-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm/5",
        className,
      )}
      data-slot="sidebar-inset"
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 p-2", className)}
      data-sidebar="header"
      data-slot="sidebar-header"
      {...props}
    />
  );
}

function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 px-[var(--sidebar-content-inset)] py-1", className)}
      data-sidebar="footer"
      data-slot="sidebar-footer"
      {...props}
    />
  );
}

function SidebarContent({
  className,
  fixedHeader,
  ...props
}: React.ComponentProps<"div"> & {
  fixedHeader?: React.ReactNode;
}) {
  return (
    <>
      {fixedHeader ? <div className="w-full shrink-0">{fixedHeader}</div> : null}
      {/* Rows take focus on click. Scroll padding would make the browser nudge
          the list whenever a focused row sits under the fade. */}
      <ScrollArea
        hideScrollbars
        scrollFade
        scrollFadePadding={false}
        // Thread rows provide keyboard access to this scroll region. Keeping
        // Base UI's viewport out of the tab order lets its presentational role
        // flatten in WebKit instead of becoming a VoiceOver interaction group.
        viewportTabIndex={-1}
        className="h-auto min-h-0 flex-1 [&>[data-slot=scroll-area-viewport]]:[--fade-size:0.75rem]"
      >
        <div
          // Reordered rows must not pull the viewport to their new position.
          className={cn(
            // Stacked groups share one inset between them instead of doubling
            // it, including across the fixed header's boundary.
            "flex w-full min-w-0 flex-col [overflow-anchor:none] group-data-[collapsible=icon]:overflow-hidden [&>[data-sidebar=group]+[data-sidebar=group]]:pt-0",
            fixedHeader && "[&>[data-sidebar=group]:first-child]:pt-0",
            className,
          )}
          data-sidebar="content"
          data-slot="sidebar-content"
          {...props}
        />
      </ScrollArea>
    </>
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("relative flex w-full min-w-0 flex-col p-[var(--sidebar-content-inset)]", className)}
      data-sidebar="group"
      data-slot="sidebar-group"
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn("flex w-full min-w-0 flex-col gap-1", className)}
      data-sidebar="menu"
      data-slot="sidebar-menu"
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("group/menu-item relative", className)}
      data-sidebar="menu-item"
      data-slot="sidebar-menu-item"
      {...props}
    />
  );
}

const sidebarMenuButtonVariants = cva(
  "peer/menu-button flex w-full cursor-pointer items-center gap-[var(--sidebar-control-gap)] overflow-hidden text-left outline-hidden ring-ring transition-[width,height,padding] hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 data-[active=true]:bg-sidebar-row-selected data-[active=true]:font-medium data-[active=true]:text-sidebar-foreground data-[state=open]:hover:bg-sidebar-row-hover data-[state=open]:hover:text-sidebar-foreground group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-[var(--sidebar-content-inset)]! [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-[var(--sidebar-icon-color)] hover:[&>svg]:text-sidebar-foreground active:[&>svg]:text-sidebar-foreground data-[active=true]:[&>svg]:text-sidebar-foreground",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        default: "h-8 rounded-[var(--control-radius)] px-[var(--sidebar-row-content-inset)] py-1.5 text-sm",
        icon: "size-8 justify-center rounded-[var(--control-radius)] p-0",
        lg: "h-12 rounded-lg p-2 text-sm group-data-[collapsible=icon]:p-0!",
        sm: "h-7 rounded-lg p-2 text-xs",
      },
      variant: {
        default: "font-medium text-sidebar-faint-80",
        outline: "bg-sidebar-control-surface ring-1 ring-sidebar-border",
      },
    },
  },
);

function SidebarMenuButton({
  isActive = false,
  variant = "default",
  size = "default",
  tooltip,
  className,
  render,
  ...props
}: useRender.ComponentProps<"button"> & {
  isActive?: boolean;
  tooltip?: string | React.ComponentProps<typeof TooltipPopup>;
} & VariantProps<typeof sidebarMenuButtonVariants>) {
  const { isMobile, state } = useSidebar();

  const defaultProps = {
    className: cn(sidebarMenuButtonVariants({ size, variant }), className),
    "data-active": isActive,
    "data-sidebar": "menu-button",
    "data-size": size,
    "data-slot": "sidebar-menu-button",
  };

  const buttonProps = mergeProps<"button">(defaultProps, props);

  const buttonElement = useRender({
    defaultTagName: "button",
    props: buttonProps,
    render,
  });

  if (!tooltip) {
    return buttonElement;
  }

  if (typeof tooltip === "string") {
    tooltip = {
      children: tooltip,
    };
  }

  return (
    <Tooltip>
      <TooltipTrigger render={buttonElement as React.ReactElement<Record<string, unknown>>} />
      <TooltipPopup align="center" hidden={state !== "collapsed" || isMobile} side="right" {...tooltip} />
    </Tooltip>
  );
}

function SidebarMenuSub({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      className={cn(
        "mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-sidebar-border border-l px-2.5 py-0.5",
        "group-data-[collapsible=icon]:hidden",
        className,
      )}
      data-sidebar="menu-sub"
      data-slot="sidebar-menu-sub"
      {...props}
    />
  );
}

function SidebarMenuSubItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      className={cn("group/menu-sub-item relative", className)}
      data-sidebar="menu-sub-item"
      data-slot="sidebar-menu-sub-item"
      {...props}
    />
  );
}

function SidebarMenuSubButton({
  size = "md",
  isActive = false,
  className,
  render,
  ...props
}: useRender.ComponentProps<"a"> & {
  size?: "sm" | "md";
  isActive?: boolean;
}) {
  const defaultProps = {
    className: cn(
      "-translate-x-px flex h-7 min-w-0 cursor-pointer items-center gap-2 overflow-hidden rounded-lg px-2 text-sidebar-foreground outline-hidden ring-ring hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset active:bg-sidebar-row-active active:text-sidebar-foreground disabled:pointer-events-none disabled:opacity-64 aria-disabled:pointer-events-none aria-disabled:opacity-64 [&>span:last-child]:truncate [&>svg:not([class*='size-'])]:size-4 [&>svg]:shrink-0 [&>svg]:text-sidebar-muted-foreground",
      "data-[active=true]:bg-sidebar-row-selected data-[active=true]:text-sidebar-foreground",
      size === "sm" && "text-xs",
      size === "md" && "text-sm",
      "group-data-[collapsible=icon]:hidden",
      className,
    ),
    "data-active": isActive,
    "data-sidebar": "menu-sub-button",
    "data-size": size,
    "data-slot": "sidebar-menu-sub-button",
  };

  return useRender({
    defaultTagName: "a",
    props: mergeProps<"a">(defaultProps, props),
    render,
  });
}

export {
  SidebarInput,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  topBarSidebarTrigger,
  useSidebar,
};
