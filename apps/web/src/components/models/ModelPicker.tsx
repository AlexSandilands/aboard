// Ported from T3 Code's ProviderModelPicker (MIT, see NOTICE): the trigger, and the popup holding the picker with
// its docked effort column. The adapters (ModelChoicePicker, CliModelPicker, T3ModelPicker) build what it lists.
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ComposerControl } from "~/components/handoff/T3LaunchPickers";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import type { SettingsTarget } from "~/components/settings/shell/settingsIndex.logic";
import { cn } from "~/lib/utils";
import { ModelPickerContent, type TypedRowsFor } from "./ModelPickerContent";
import type { PickerIcon as PickerIconKind, PickerModel, PickerRow, PickerTab } from "./modelPicker.logic";
import { PickerIcon } from "./PickerIcon";

/** Holds the page still behind the open picker; its lifetime is the popup element's. */
function lockBackgroundScroll(popup: HTMLElement | null) {
  if (!popup) return;
  const { documentElement, body } = document;
  const previousOverscroll = documentElement.style.overscrollBehavior;
  const previousOverflow = body.style.overflow;
  const previousPaddingRight = body.style.paddingRight;
  const scrollbarWidth = window.innerWidth - documentElement.clientWidth;
  documentElement.style.overscrollBehavior = "contain";
  body.style.overflow = "hidden";
  if (scrollbarWidth > 0) body.style.paddingRight = `${scrollbarWidth}px`;
  const allowed = (target: EventTarget | null) =>
    target instanceof Element && target.closest("[data-model-picker-content], [data-model-picker-effort]");
  const preventWheel = (event: WheelEvent) => {
    if (!allowed(event.target)) event.preventDefault();
  };
  const preventTouch = (event: TouchEvent) => {
    if (!allowed(event.target)) event.preventDefault();
  };
  document.addEventListener("wheel", preventWheel, { capture: true, passive: false });
  document.addEventListener("touchmove", preventTouch, { capture: true, passive: false });
  return () => {
    document.removeEventListener("wheel", preventWheel, { capture: true });
    document.removeEventListener("touchmove", preventTouch, { capture: true });
    documentElement.style.overscrollBehavior = previousOverscroll;
    body.style.overflow = previousOverflow;
    body.style.paddingRight = previousPaddingRight;
  };
}

/**
 * Another picker the main one opens in its own frame, from a tab of its sidebar: T3 Code's catalog beside the CLIs'
 * models. It takes the whole popup, with a back button to the main list.
 */
export interface DrillIn {
  /** The sidebar tab that opens it, after the main model's own. */
  tab: PickerTab;
  /** Open in it: what is saved is one of its picks. */
  selected: boolean;
  /** Its frame's title beside the back button. */
  title: string;
  model: () => PickerModel;
  loading?: boolean;
  emptyLabel?: string;
  onPick: (row: PickerRow) => void;
  renderEffortColumn: () => ReactNode;
  /** It was opened: what it lists can be fetched now. */
  onEnter?: () => void;
}

export interface ModelPickerProps {
  /**
   * What the list shows. A function is called only while the popup is open: building the rows reads every provider's
   * models, and a settings page has a dozen pickers that re-render on each change while they sit closed.
   */
  model: PickerModel | (() => PickerModel);
  typedRows?: TypedRowsFor;
  loading?: boolean;
  emptyLabel?: string;
  onPick: (row: PickerRow) => void;
  /** The trigger's text and mark; a muted "Choose a model" without one. */
  triggerLabel: string | null;
  triggerIcon: PickerIconKind | null;
  /** After the name inside the trigger, such as the effort level. */
  triggerSuffix?: string | null;
  /** The control's accessible name, e.g. "Reviewer model". */
  ariaLabel: string;
  size?: "sm" | "xs";
  className?: string;
  disabled?: boolean;
  /**
   * Docks an effort column beside the list. The popup then stays open after a pick of a model with levels, and focus
   * moves to them; a pick of a row that `closes` (a tier, the CLI's default) closes it.
   */
  effortColumn?: ReactNode;
  /** Builds the effort column only while the popup is open, in place of `effortColumn`. */
  renderEffortColumn?: () => ReactNode;
  /** A second picker opened from a sidebar tab (DrillIn). */
  drillIn?: DrillIn;
  /**
   * The trigger: the composer's control, or a full-width row of a menu (a reviewer in a list) that opens the picker
   * beside it, with `leading` before its mark.
   */
  variant?: "control" | "row";
  leading?: ReactNode;
}

/** Calls `model` once the popup renders it, not while the picker sits closed. */
function LazyContent({
  model,
  ...props
}: Omit<ComponentProps<typeof ModelPickerContent>, "model"> & {
  model: ModelPickerProps["model"];
}) {
  return <ModelPickerContent model={typeof model === "function" ? model() : model} {...props} />;
}

/** Calls `render` once the popup renders it. */
function Deferred({ render }: { render: () => ReactNode }) {
  return render();
}

export function ModelPicker(props: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const openSettings = useOpenSettings();
  const { drillIn } = props;
  const [drilled, setDrilled] = useState(false);
  // A phone has no room beside a menu: there a row's picker opens below it, as any other does.
  const narrow = useMediaQuery("max-sm");
  const docked = props.effortColumn !== undefined || props.renderEffortColumn !== undefined || drillIn !== undefined;

  /** Focuses the selected level, else the first; with "any", the column's first enabled row. */
  const focusEffort = (rows: "levels" | "any") => {
    const column = popupRef.current?.querySelector("[data-model-picker-effort]");
    const level =
      column?.querySelector<HTMLElement>('[data-effort-level][aria-checked="true"]:not(:disabled)') ??
      column?.querySelector<HTMLElement>("[data-effort-level]:not(:disabled)");
    const row =
      level ?? (rows === "any" ? column?.querySelector<HTMLElement>("[data-effort-row]:not(:disabled)") : null);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  };

  const pick = (row: PickerRow, onPick = props.onPick) => {
    if (props.disabled) return;
    onPick(row);
    if (!docked || row.closes) {
      setOpen(false);
      return;
    }
    // The column renders the new model's levels once the saved choice comes back, so wait a frame past that.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => focusEffort("levels")));
  };

  const label = props.triggerLabel ?? "Choose a model";
  const tooltip = [label, props.triggerSuffix].filter(Boolean).join(" · ");

  const shared = {
    searchInputRef,
    onRequestClose: () => setOpen(false),
    onOpenSettings: (target: SettingsTarget) => openSettings(target),
    ...(docked ? { docked, onFocusEffort: () => focusEffort("any") } : {}),
  };
  const mainModel = (): PickerModel => {
    const built = typeof props.model === "function" ? props.model() : props.model;
    return drillIn ? { ...built, tabs: [...built.tabs, drillIn.tab] } : built;
  };
  const enter = () => {
    drillIn?.onEnter?.();
    setDrilled(true);
    window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
  };
  const leave = () => {
    setDrilled(false);
    window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
  };
  const content =
    drillIn && drilled ? (
      // Keyed, so the main list's tab and search don't carry over into T3's, nor back.
      <div key="drill" className="flex min-h-0 flex-col max-sm:w-full">
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/70 bg-muted/30 px-1.5">
          <button
            type="button"
            aria-label="Back to all models"
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:bg-foreground/10"
            onClick={leave}
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
            <PickerIcon icon={drillIn.tab.icon} className="size-4" />
          </button>
          <span className="min-w-0 truncate text-sm text-foreground">{drillIn.title}</span>
        </div>
        <LazyContent
          model={drillIn.model}
          loading={drillIn.loading}
          emptyLabel={drillIn.emptyLabel}
          onPick={(row) => pick(row, drillIn.onPick)}
          className="min-h-0 flex-1"
          {...shared}
        />
      </div>
    ) : (
      <LazyContent
        key="main"
        model={mainModel}
        typedRows={props.typedRows}
        loading={props.loading}
        emptyLabel={props.emptyLabel}
        onPick={pick}
        onSelectTab={(id) => {
          if (id !== drillIn?.tab.id) return false;
          enter();
          return true;
        }}
        {...shared}
      />
    );
  const effort = drillIn && drilled ? drillIn.renderEffortColumn : props.renderEffortColumn;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        // Opens on the frame of what is saved: T3 Code's for a T3 Code model.
        if (next) {
          setDrilled(Boolean(drillIn?.selected));
          if (drillIn?.selected) drillIn.onEnter?.();
        }
        setOpen(props.disabled ? false : next);
      }}
    >
      {props.variant === "row" ? (
        <PopoverTrigger
          render={
            <button
              type="button"
              aria-label={[props.ariaLabel, label, props.triggerSuffix].filter(Boolean).join(", ")}
              className={cn(
                "flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm ps-2 pe-1 text-left text-sm text-foreground outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-64 data-popup-open:bg-accent",
                props.className,
              )}
              disabled={props.disabled}
            />
          }
        >
          {props.leading}
          {props.triggerIcon ? <PickerIcon icon={props.triggerIcon} /> : null}
          <span className={cn("min-w-0 flex-1 truncate", !props.triggerLabel && "text-muted-foreground")}>{label}</span>
          {props.triggerSuffix ? (
            <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{props.triggerSuffix}</span>
          ) : null}
          <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 opacity-50" />
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          render={
            <ComposerControl
              size={props.size}
              aria-label={[props.ariaLabel, label, props.triggerSuffix].filter(Boolean).join(", ")}
              className={cn("min-w-0 max-w-64 shrink justify-between whitespace-nowrap", props.className)}
              disabled={props.disabled}
            />
          }
        >
          <span className={cn("flex min-w-0 flex-1 items-center", props.size === "xs" ? "gap-1" : "gap-1.5")}>
            {props.triggerIcon ? <PickerIcon icon={props.triggerIcon} /> : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    className={cn("min-w-0 flex-1 truncate text-left", !props.triggerLabel && "text-muted-foreground")}
                  />
                }
              >
                {label}
              </TooltipTrigger>
              <TooltipPopup side="top">{tooltip}</TooltipPopup>
            </Tooltip>
            {props.triggerSuffix ? (
              <span className="max-w-24 shrink-0 truncate text-muted-foreground">{props.triggerSuffix}</span>
            ) : null}
          </span>
          <ChevronDownIcon aria-hidden className="-me-1 size-3.5 opacity-60" />
        </PopoverTrigger>
      )}
      <PopoverPopup
        ref={(popup) => {
          popupRef.current = popup;
          const unlock = lockBackgroundScroll(popup);
          return () => {
            popupRef.current = null;
            unlock?.();
          };
        }}
        initialFocus={searchInputRef}
        // A row of a menu opens the picker beside the menu, not over it.
        {...(props.variant === "row" && !narrow ? { side: "right" as const, sideOffset: 6 } : {})}
        align="start"
        collisionAvoidance={docked ? { align: "shift", fallbackAxisSide: "none" } : undefined}
        className="before:hidden"
        padding="none"
      >
        {docked ? (
          // One fixed height, so a model with more levels never resizes the popup; short windows shrink it.
          <div className="flex h-86.5 max-h-(--available-height) min-h-0 max-sm:h-auto max-sm:flex-col">
            {content}
            {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- catches Left from the column's own radios to return to the search */}
            <div
              data-model-picker-effort
              className="flex min-h-0 w-48 flex-col border-l border-border/70 bg-muted/40 sm:shrink-0 max-sm:h-64 max-sm:w-full max-sm:border-t max-sm:border-l-0"
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" || event.altKey || event.ctrlKey || event.metaKey) return;
                event.preventDefault();
                event.stopPropagation();
                searchInputRef.current?.focus();
              }}
            >
              {effort ? <Deferred render={effort} /> : props.effortColumn}
            </div>
          </div>
        ) : (
          content
        )}
      </PopoverPopup>
    </Popover>
  );
}
