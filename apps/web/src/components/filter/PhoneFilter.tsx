import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { BookmarkIcon, FunnelIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useBoardFilterParams, useBoardFilters } from "~/components/board/boardNavigation";
import { Button } from "~/components/ui/button";
import { DialogPortal } from "~/components/ui/dialog";
import { activeView } from "~/components/views/views.logic";
import { cn } from "~/lib/utils";
import { useFilterPanel } from "~/state/ui";
import { useSavedViews } from "~/state/views";
import { MistakeChip, TermChip } from "./FilterChips";
import { FilterInput, useSuggesting } from "./FilterInput";
import { filterCount, termId } from "./filterTerms.logic";
import { useFilterField, type FilterField } from "./useFilterField";
import { useFilterPanels } from "./useFilterPanels";

/**
 * A phone's filters: the button in the top bar, which opens the field and the panel over the whole screen, and the
 * filters that are on in a row under the bar. `children` is the bar around the button.
 */
export function PhoneFilter({ inList, children }: { inList: boolean; children: (button: ReactNode) => ReactNode }) {
  const open = useFilterPanel((s) => s.open);
  const setOpen = useFilterPanel((s) => s.setOpen);
  const filters = useBoardFilters();
  const field = useFilterField();
  // The keyboard takes half the screen, so it comes only when the text is what was tapped.
  const [typing, setTyping] = useState(false);
  // Left open it would cover the board as that comes back.
  useEffect(() => () => setOpen(false), [setOpen]);
  const count = filterCount(filters);
  const show = (withKeyboard: boolean) => {
    setTyping(withKeyboard);
    setOpen(true);
  };
  const close = () => {
    field.finish();
    setOpen(false);
  };
  return (
    <>
      {children(
        <Button
          variant={count > 0 ? "secondary" : "ghost-muted"}
          size="icon"
          aria-label={count > 0 ? `Filters: ${count} on` : "Filter tasks"}
          onClick={() => show(false)}
        >
          <FunnelIcon className={cn(count > 0 && "text-primary")} />
        </Button>,
      )}
      <ActiveFilters field={field} inList={inList} onEdit={() => show(true)} />
      <DialogPrimitive.Root open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
        <DialogPortal>
          <FullScreen field={field} typing={typing} onClose={close} />
        </DialogPortal>
      </DialogPrimitive.Root>
    </>
  );
}

function FullScreen({ field, typing, onClose }: { field: FilterField; typing: boolean; onClose: () => void }) {
  const popup = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const { panels, instead } = useFilterPanels();
  const suggesting = useSuggesting(panels, field, onClose, typing);
  return (
    <DialogPrimitive.Popup
      ref={popup}
      data-slot="dialog-popup"
      initialFocus={typing ? input : popup}
      className="fixed inset-0 z-50 flex h-dvh flex-col bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-foreground outline-none transition-[opacity,translate] duration-200 data-ending-style:translate-y-2 data-ending-style:opacity-0 data-starting-style:translate-y-2 data-starting-style:opacity-0 motion-reduce:transition-none"
    >
      <DialogPrimitive.Title className="sr-only">Filter tasks</DialogPrimitive.Title>
      <div className="flex shrink-0 items-start gap-1 border-b border-border/65 py-1.5 ps-3 pe-1.5">
        <div
          className={cn(
            "flex min-h-10 min-w-0 flex-1 items-start gap-2 rounded-lg border px-2.5 py-0.75 focus-within:ring-3",
            field.mistakes.length > 0
              ? "border-[color-mix(in_oklab,var(--warning)_75%,var(--color-input))] focus-within:ring-warning/12"
              : "border-input focus-within:border-[color-mix(in_oklab,var(--ring)_38%,var(--color-input))] focus-within:ring-ring/10",
          )}
        >
          <FunnelIcon aria-hidden className="mt-1.75 size-4.5 shrink-0 text-primary" />
          <FilterInput field={field} suggesting={suggesting} inputRef={input} onClose={onClose} large />
        </div>
        <Button variant="ghost-muted" size="icon" aria-label="Close the filters" onClick={onClose}>
          <XIcon />
        </Button>
      </div>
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
        <panels.PhoneFilterPanel field={field} onDone={onClose} />
      )}
    </DialogPrimitive.Popup>
  );
}

const CHIP = "inline-flex h-8 max-w-56 shrink-0 items-center rounded-md border border-primary/30 bg-primary/8 text-sm";

/**
 * The filters that are on, under the top bar, which has no room for them on a phone. The projects are in the bar, and the
 * epic has a heading of its own in the list.
 */
function ActiveFilters({ field, inList, onEdit }: { field: FilterField; inList: boolean; onEdit: () => void }) {
  const { text: words } = useBoardFilters();
  const view = activeView(useSavedViews(), useBoardFilterParams());
  const terms = field.terms.filter(({ key, not }) => not || (key !== "project" && !(inList && key === "epic")));
  if (terms.length + field.mistakes.length === 0 && !words) return null;
  const edit = (token: Parameters<FilterField["edit"]>[0]) => {
    field.edit(token);
    onEdit();
  };
  return (
    <div
      role="group"
      aria-label="Filters"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-4 pb-2 [scrollbar-width:none]"
    >
      {view ? (
        <span className={CHIP}>
          <BookmarkIcon aria-hidden className="ms-2 size-3.5 shrink-0 text-primary" />
          <span className="min-w-0 truncate ps-1.5 font-medium">{view.name}</span>
          <Button variant="ghost-muted" size="icon-xs" aria-label="Reset filters" onClick={field.reset}>
            <XIcon />
          </Button>
        </span>
      ) : null}
      {words ? (
        <span className={CHIP}>
          <button
            type="button"
            aria-label={`Change the search “${words}”`}
            onClick={onEdit}
            className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <SearchIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span className="min-w-0 truncate">{words}</span>
          </button>
          <Button variant="ghost-muted" size="icon-xs" aria-label="Clear search" onClick={() => field.type("")}>
            <XIcon />
          </Button>
        </span>
      ) : null}
      {terms.map((term) => (
        <TermChip
          key={termId(term)}
          term={term}
          names={field.names}
          large
          onEdit={() => edit(term)}
          onRemove={() => field.remove(term)}
        />
      ))}
      {field.mistakes.map((mistake) => (
        <MistakeChip
          key={mistake.token}
          mistake={mistake}
          large
          onEdit={() => edit(mistake)}
          onRemove={() => field.removeMistake(mistake)}
        />
      ))}
    </div>
  );
}
