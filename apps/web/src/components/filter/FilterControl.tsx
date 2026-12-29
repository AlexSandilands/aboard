import { FunnelIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { prefersReducedMotion } from "~/components/board/cardMotion";
import { useBoardFilters, useResetFilters } from "~/components/board/boardNavigation";
import { useShortcutLabel } from "~/components/layout/useKeybindings";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useFilterPanel } from "~/state/ui";
import { FilterInput, useSuggesting } from "./FilterInput";
import { filterCount, splitText, termText } from "./filterTerms.logic";
import { useFilterField, type FilterField } from "./useFilterField";
import { preloadFilterPanels, useFilterPanels } from "./useFilterPanels";

const OPEN_MS = 240;
const CLOSE_MS = 180;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/**
 * The top bar's filter button, at the end of the empty part of the bar. It grows into the filter field, over that part or
 * over the whole of a narrow bar, with the panel under it, and the field shrinks back into it. The header has to be
 * `relative`, and above what is under it.
 */
export function FilterControl() {
  const open = useFilterPanel((s) => s.open);
  const setOpen = useFilterPanel((s) => s.setOpen);
  const field = useFilterField();
  const button = useRef<HTMLButtonElement>(null);
  // The field stays until it has shrunk.
  const [shown, setShown] = useState(open);
  if (open && !shown) setShown(true);

  // The focus that comes back with it isn't a question about what the button does.
  const [quiet, setQuiet] = useState(false);
  // Once it is closed: until then the button is inert, and can't take the focus.
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    button.current?.focus({ preventScroll: true });
  }, [open]);

  // Left open it would be so again as the board comes back.
  useEffect(() => () => setOpen(false), [setOpen]);

  const close = (how: { refocus: boolean }) => {
    refocus.current = how.refocus;
    setQuiet(how.refocus);
    field.finish();
    setOpen(false);
  };
  return (
    <div className="flex min-w-fit flex-1 items-center justify-end self-stretch @min-[56rem]/topbar:relative">
      <ClosedFilter
        ref={button}
        field={field}
        open={open}
        quiet={quiet}
        onLeft={() => setQuiet(false)}
        onOpen={() => setOpen(true)}
      />
      {shown ? (
        <OpenFilter field={field} open={open} button={button} onClose={close} onGone={() => setShown(false)} />
      ) : null}
    </div>
  );
}

/** The button: a funnel, and with filters on their number and an × that takes them off. */
function ClosedFilter({
  ref,
  field,
  open,
  quiet,
  onLeft,
  onOpen,
}: {
  ref: RefObject<HTMLButtonElement | null>;
  field: FilterField;
  open: boolean;
  /** Keeps the tooltip away until the focus or the pointer has left. */
  quiet: boolean;
  onLeft: () => void;
  onOpen: () => void;
}) {
  const filters = useBoardFilters();
  const reset = useResetFilters();
  const shortcut = useShortcutLabel("filter.open");
  const count = filterCount(filters);
  const { words } = splitText(filters.text, field.names);
  const on = [
    ...field.terms.filter((term) => term.key !== "project" || term.not).map((term) => termText(term, field.names)),
    ...field.mistakes.map((mistake) => mistake.token),
    ...(words ? [words] : []),
  ];
  return (
    <div
      data-vt-move
      inert={open}
      className={cn(
        "flex shrink-0 items-center rounded-md",
        count > 0 && "h-7 border border-primary/30 bg-primary/8 pe-0.5",
      )}
    >
      <Tooltip disabled={quiet}>
        <TooltipTrigger
          render={
            <Button
              ref={ref}
              variant="ghost-muted"
              size={count > 0 ? "xs" : "icon-sm"}
              aria-label={count > 0 ? `Filters: ${count} on` : "Filter tasks"}
              aria-expanded={open}
              onClick={onOpen}
              onBlur={onLeft}
              onPointerEnter={preloadFilterPanels}
              onPointerLeave={onLeft}
              className={cn(count > 0 && "h-6.5 gap-1.5 px-1.5 text-foreground")}
            />
          }
        >
          <FunnelIcon className={cn(count > 0 && "text-primary")} />
          {count > 0 ? <span className="font-semibold tabular-nums">{count}</span> : null}
        </TooltipTrigger>
        <TooltipPopup className="max-w-96">
          {count > 0 ? on.join("  ") : shortcut ? `Filter (${shortcut})` : "Filter"}
        </TooltipPopup>
      </Tooltip>
      {count > 0 ? (
        <Button variant="ghost-muted" size="icon-micro" aria-label="Reset filters" onClick={() => void reset()}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

function OpenFilter({
  field,
  open,
  button,
  onClose,
  onGone,
}: {
  field: FilterField;
  open: boolean;
  button: RefObject<HTMLButtonElement | null>;
  onClose: (how: { refocus: boolean }) => void;
  onGone: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const { panels, instead } = useFilterPanels();
  const suggesting = useSuggesting(panels, field, () => onClose({ refocus: true }));
  const gone = useEffectEvent(onGone);
  useLayoutEffect(() => {
    if (open) input.current?.focus({ preventScroll: true });
    const from = button.current?.parentElement?.getBoundingClientRect();
    const to = box.current?.getBoundingClientRect();
    if (!from || !to || !frame.current || !content.current || prefersReducedMotion()) {
      if (!open) gone();
      return;
    }
    const small = { marginLeft: `${from.left - to.left}px`, marginRight: `${to.right - from.right}px` };
    const full = { marginLeft: "0px", marginRight: "0px" };
    // The chips keep the lines they have in the whole field, and come into view as it grows.
    content.current.style.width = `${to.width - 2}px`;
    const frames = open ? [small, full] : [full, small];
    const size = frame.current.animate(frames, { duration: open ? OPEN_MS : CLOSE_MS, easing: EASE, fill: "forwards" });
    const fade = content.current.animate(open ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 1 }, { opacity: 0 }], {
      duration: open ? OPEN_MS : CLOSE_MS / 2,
      fill: "forwards",
    });
    const inner = content.current;
    size.onfinish = () => {
      if (!open) return gone();
      size.cancel();
      inner.style.width = "";
    };
    return () => {
      size.cancel();
      fade.cancel();
      inner.style.width = "";
    };
  }, [open, button]);

  const pressedOutside = useEffectEvent((event: PointerEvent) => {
    if (event.target instanceof Node && !box.current?.contains(event.target)) onClose({ refocus: false });
  });
  useEffect(() => {
    if (!open) return;
    const listener = (event: PointerEvent) => pressedOutside(event);
    document.addEventListener("pointerdown", listener, { capture: true });
    return () => document.removeEventListener("pointerdown", listener, { capture: true });
  }, [open]);

  const focusInput = () => input.current?.focus({ preventScroll: true });
  const wrong = field.mistakes.length > 0;
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Escape and leaving it close it, wherever the focus is in it
    <div
      ref={box}
      inert={!open}
      // Named a popup, so the app's own shortcuts leave its keys alone (`isInsidePopup`).
      data-slot="filter-popup"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        onClose({ refocus: true });
      }}
      // A chip or a note that is taken off takes the focus with it.
      onClick={() =>
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) focusInput();
        })
      }
      onBlur={(event) => {
        // To another part of the page, not to another window.
        if (open && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget))
          onClose({ refocus: false });
      }}
      className="absolute start-(--workspace-gutter-start) end-(--filter-field-end,var(--workspace-gutter-end)) top-[calc((var(--workspace-topbar-height)-2rem)/2)] z-10 [-webkit-app-region:no-drag] @min-[56rem]/topbar:inset-x-0"
    >
      <div
        ref={frame}
        className={cn(
          "flex justify-end overflow-hidden rounded-lg border bg-popover",
          wrong ? "border-warning" : "border-ring",
          open && (wrong ? "ring-2 ring-warning/25" : "ring-2 ring-ring/30"),
        )}
      >
        <div ref={content} className="flex w-full shrink-0 items-start gap-2 py-1 ps-2 pe-1">
          <FunnelIcon aria-hidden className="mt-0.75 size-4 shrink-0 text-primary" />
          <FilterInput
            field={field}
            suggesting={suggesting}
            inputRef={input}
            onClose={() => onClose({ refocus: true })}
            onDown={() => box.current?.querySelector<HTMLElement>("[data-filter-row]")?.focus()}
          />
          <Button
            variant="ghost-muted"
            size="icon-micro"
            aria-label="Close the filter field"
            onClick={() => onClose({ refocus: true })}
            className="size-5.5"
          >
            <XIcon />
          </Button>
        </div>
      </div>
      {/* The bar may be narrower than the panel, which then reaches over what is beside it. */}
      <div className="pointer-events-none absolute inset-x-0 top-full flex pt-1.5">
        {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- typing goes on in the field after a press in the panel */}
        <div
          onPointerDown={keepsFocus}
          onMouseDown={keepsFocus}
          onKeyDown={(event) => {
            const { key, target } = event;
            if (key.length !== 1 || key === " " || event.ctrlKey || event.metaKey || event.altKey) return;
            if (!(target instanceof HTMLInputElement)) focusInput();
          }}
          className={cn(
            "dropdown-glass pointer-events-auto ms-auto flex w-full max-w-[38.75rem] min-w-[26rem] flex-col rounded-lg text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] transition-[opacity,translate] duration-150 motion-reduce:transition-none dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)] starting:-translate-y-1.5 starting:opacity-0",
            "max-h-[calc(100dvh-var(--workspace-topbar-height)-1rem)]",
            suggesting.on ? "" : "h-[30.75rem]",
            open ? "delay-75" : "-translate-y-1.5 opacity-0",
          )}
        >
          {!panels ? (
            instead
          ) : suggesting.on ? (
            <panels.FilterSuggestions
              field={field}
              suggestions={suggesting.suggestions}
              marked={suggesting.marked}
              onChoose={suggesting.choose}
            />
          ) : (
            <panels.FilterPanel field={field} onNamed={focusInput} />
          )}
        </div>
      </div>
    </div>
  );
}

/** A press in the panel leaves the focus in the field, so one can type on. Not in a field of the panel's own. */
function keepsFocus(event: { target: EventTarget; preventDefault: () => void }) {
  if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
}
