// The one layout of the pages about agents (Providers, Models, Skills, Custom hand-offs): a card with a list down the left and the selected item's settings on the right
// (stacked on a narrow page). Providers and Models are both this card, so the page reads as one system however many
// providers or models there are: each is a row in a list, never a column.
import { ChevronLeftIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import { InfoHover, SETTINGS_PICKER_WIDTH, SettingsGroup } from "../shell/settingsLayout";

/**
 * The look of a model picker as a settings control: the field border every other control in a row has, but wider
 * (w-72 against the w-56 of inputs), because a T3 Code catalog name plus its effort ("Claude Sonnet 4.5 Medium")
 * doesn't fit in w-56.
 */
export const CONTROL_PICKER = cn(
  "w-full max-w-none justify-between rounded-lg border-input bg-background font-normal text-foreground shadow-xs/5 dark:bg-input/32",
  SETTINGS_PICKER_WIDTH,
);

/** As high as the scroller, less its padding and the card's border. */
const PANE_HEIGHT = "@min-[48rem]/split:max-h-[calc(100cqh-2rem-2px)]";

/**
 * The card. Narrower than 48rem it stacks the list over the detail; with `detailOpen` set it shows one at a time
 * instead, as a phone would: the list, or the detail once something is picked (the detail then needs a way back,
 * `SplitBack`).
 */
export function SplitCard({
  list,
  children,
  detailOpen,
  wideList = false,
  panes,
}: {
  list: ReactNode;
  children: ReactNode;
  detailOpen?: boolean;
  /** A wider list column, for rows that end in a label of their own (a custom hand-off's "No dialog"). */
  wideList?: boolean;
  /**
   * What is selected, for a list too long to scroll with the page: side by side, the list and the detail each scroll by
   * themselves, within the scroller's height (`SettingsScroller`'s `fit`). The detail starts at its top for each.
   */
  panes?: string;
}) {
  const oneAtATime = detailOpen !== undefined;
  return (
    <div className="@container/split">
      <SettingsGroup
        className={cn(
          "overflow-hidden @min-[48rem]/split:grid [&>*+*]:border-t-0",
          wideList
            ? "@min-[48rem]/split:grid-cols-[19rem_minmax(0,1fr)]"
            : "@min-[48rem]/split:grid-cols-[16rem_minmax(0,1fr)]",
        )}
      >
        <div
          className={cn(
            "border-b border-border/60 bg-muted/10 @min-[48rem]/split:border-r @min-[48rem]/split:border-b-0",
            oneAtATime && "border-b-0",
            oneAtATime && detailOpen && "hidden @min-[48rem]/split:block",
            panes !== undefined &&
              cn(
                PANE_HEIGHT,
                "@min-[48rem]/split:[&>*]:flex @min-[48rem]/split:[&>*]:max-h-[inherit] @min-[48rem]/split:[&>*]:flex-col",
              ),
          )}
        >
          {list}
        </div>
        <div
          key={panes}
          className={cn(
            "min-w-0",
            oneAtATime && !detailOpen && "hidden @min-[48rem]/split:block",
            panes !== undefined &&
              cn(PANE_HEIGHT, "@min-[48rem]/split:overflow-y-auto @min-[48rem]/split:overscroll-contain"),
          )}
        >
          {children}
        </div>
      </SettingsGroup>
    </div>
  );
}

/** The detail's way back to the list when the card shows one at a time; hidden once both fit side by side. */
export function SplitBack({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <div className="px-3 @min-[48rem]/split:hidden sm:px-4">
      <button
        type="button"
        className="-ms-1 inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onBack}
      >
        <ChevronLeftIcon aria-hidden className="size-3.5" />
        {label}
      </button>
    </div>
  );
}

/** The list: groups of items with a rule between every row. */
export function SplitList({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="listbox" aria-label={label} className="[&>*+*]:border-t [&>*+*]:border-border/50">
      {children}
    </div>
  );
}

/** A run of items, with an optional muted heading; a settings target of its own when it has an id. */
export function SplitListGroup({ id, label, children }: { id?: string; label?: string; children: ReactNode }) {
  return (
    <div id={id} className="scroll-mt-4 [&>*+*]:border-t [&>*+*]:border-border/50">
      {label ? (
        <div className="px-3 pt-3 pb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase sm:px-4">
          {label}
        </div>
      ) : null}
      {children}
    </div>
  );
}

/** One row of the list: a mark, a name with an optional badge, a line under it, and room for a control at the end. */
export function SplitListItem({
  id,
  icon,
  title,
  badge,
  subtitle,
  selected,
  onSelect,
  trailing,
  dimmed = false,
}: {
  id?: string;
  icon: ReactNode;
  title: string;
  badge?: ReactNode;
  subtitle?: ReactNode;
  selected: boolean;
  onSelect: () => void;
  trailing?: ReactNode;
  /** Switched off: its mark and name fade, as a switched-off provider's do, and its switch stays as it is. */
  dimmed?: boolean;
}) {
  return (
    <div
      id={id}
      className={cn(
        "flex scroll-mt-4 items-center gap-2 pe-3 transition-colors sm:pe-4",
        selected ? "bg-accent/60" : "hover:bg-muted/25",
      )}
    >
      <button
        type="button"
        role="option"
        aria-selected={selected}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-3 ps-3 text-left outline-none focus-visible:bg-muted/25 sm:ps-4"
        onClick={onSelect}
      >
        <span className={cn("flex shrink-0", dimmed && "opacity-50")}>{icon}</span>
        <span className="min-w-0 flex-1">
          <span className={cn("flex items-center gap-2 text-sm", dimmed ? "text-muted-foreground" : "text-foreground")}>
            <span className="truncate">{title}</span>
            {badge}
          </span>
          {subtitle ? <span className="block truncate text-xs text-muted-foreground">{subtitle}</span> : null}
        </span>
      </button>
      {trailing}
    </div>
  );
}

/** The list's last row: an action such as "Add provider". */
export function SplitListAction({
  id,
  icon,
  label,
  disabled,
  onClick,
}: {
  id?: string;
  icon: ReactNode;
  label: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      id={id}
      type="button"
      disabled={disabled}
      className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground disabled:cursor-default disabled:opacity-64 disabled:hover:bg-transparent disabled:hover:text-muted-foreground sm:px-4"
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  );
}

/** The detail pane's content: a header, then sections, spaced as the provider editor's are. */
export function DetailBody({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-5 py-4">{children}</div>;
}

/** The selected item's name, one line under it, and its actions, above its sections. */
export function DetailHeader({
  icon,
  title,
  subtitle,
  actions,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 px-3 sm:px-4">
      <div className="flex min-w-0 items-center gap-3">
        {icon}
        <div className="min-w-0">
          <h2 className="text-base font-medium text-foreground">{title}</h2>
          {subtitle ? <p className="text-xs text-muted-foreground">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-1">{actions}</div> : null}
    </div>
  );
}

/** One titled part of the detail: a muted heading over a card of rows, inset like the list beside it. */
export function DetailSection({
  title,
  info,
  children,
}: {
  title: string;
  /** What the section is about, behind an info button beside its heading, so the heading needs no paragraph. */
  info?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2 px-3 sm:px-4">
      <h3 className="flex items-center gap-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
        {info ? (
          <span className="normal-case tracking-normal">
            <InfoHover label={`More about ${title}`}>{info}</InfoHover>
          </span>
        ) : null}
      </h3>
      <SettingsGroup>{children}</SettingsGroup>
    </section>
  );
}
