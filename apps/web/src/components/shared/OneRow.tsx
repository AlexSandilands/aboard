import { ChevronRightIcon, TriangleAlertIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { EditingControls } from "~/components/layout/OfflineBanner";
import { cn } from "~/lib/utils";
import { InfoHover } from "./InfoHover";

/*
 * The one row every section of the task panel is made of (docs/reference/style.md, "The task panel").
 *
 *   [icon]  name                                    end
 *           detail
 *           children
 *
 * The icon stands under the section's chevron and the name under its title, so an open section has two left edges
 * and one right edge. Sizes: 14px for what is read (name, children), 12px for what is about it (detail, end).
 */

/** The grid a row and everything lined up with one uses: the icon's column, then the text. */
const GRID = "grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2";

/** For what isn't a row but starts in line with the rows' names. */
export const IN_LINE = "ps-6";

export const ROW_TONE = {
  muted: "text-muted-foreground",
  info: "text-info-foreground",
  success: "text-success",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
} as const;
export type RowTone = keyof typeof ROW_TONE;
/** A flag's colour wherever the panel shows it: the folded section, the open one and Now. */
export const FLAG_TONE = { warning: ROW_TONE.warning, error: ROW_TONE.error };

/** A quiet value with a chevron, in place of a boxed select: the box shows on hover and focus. */
export const QUIET_CONTROL =
  "w-auto min-w-0 max-w-56 border-transparent bg-transparent px-1.75 text-xs shadow-none before:hidden hover:bg-accent light:bg-transparent light:hover:bg-accent dark:bg-transparent dark:hover:bg-accent -me-1.75 [&_svg]:size-3.5!";
/** What is set on this task reads bright; what it takes from elsewhere, or doesn't have, reads muted. */
export const valueInk = (set: boolean) => (set ? "text-foreground/85" : "text-muted-foreground");

export function OneRow({
  icon,
  tone = "muted",
  name,
  strong = false,
  detail,
  detailTone = "muted",
  end,
  menu,
  menuShown = false,
  target,
  expanded,
  dense = false,
  centered = false,
  className,
  children,
  ...group
}: {
  icon?: ReactNode;
  tone?: RowTone;
  name: ReactNode;
  /** Now's rows: a title of its own rather than a line of a section. */
  strong?: boolean;
  detail?: ReactNode;
  detailTone?: RowTone;
  /** The row's state, value or control, on the right edge. */
  end?: ReactNode;
  /** A row's own menu or remove button. It shows on hover and focus, and always on touch or with `menuShown`. */
  menu?: ReactNode;
  menuShown?: boolean;
  /** Makes the whole head of the row press this: a link, or a button. */
  target?: ComponentProps<"a"> | (ComponentProps<"button"> & { href?: undefined });
  /** Set on a row that opens in place; draws the chevron. */
  expanded?: boolean;
  dense?: boolean;
  /** The icon and the end stand midway beside both lines, for a row that is one thing to press (a session). */
  centered?: boolean;
} & Omit<ComponentProps<"div">, "name">) {
  // The head is pressed through the name, whose ::after covers it, so the menu and the controls stay their own.
  const press =
    "block w-full cursor-pointer text-start outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring disabled:cursor-default aria-disabled:cursor-default";
  const text = cn(
    "min-w-0 text-sm leading-5 wrap-anywhere",
    strong ? "font-medium text-foreground" : "text-foreground/85",
  );
  const detailLine = detail ? (
    <div
      className={cn(
        "col-start-2 mt-0.5 min-w-0 text-xs leading-4 wrap-anywhere",
        // Buttons are taller on a phone, and would touch this line.
        strong && end && "max-sm:mt-1.5",
        ROW_TONE[detailTone],
      )}
    >
      {detail}
    </div>
  ) : null;
  return (
    <div {...group} data-row className={className}>
      <div
        className={cn(
          GRID,
          "group/row relative -mx-2 rounded-lg px-2",
          dense ? "py-1" : "py-1.5",
          target && "hover:bg-foreground/4 has-[[data-popup-open]]:bg-foreground/4",
        )}
      >
        <span
          className={cn(
            "flex h-5 items-center justify-center [&_svg]:size-4 [&_svg]:shrink-0",
            centered && "self-center",
            ROW_TONE[tone],
          )}
        >
          {icon}
        </span>
        {/* The detail has the whole width under the name and the controls, so a button never squeezes it. */}
        <div className={cn("flex min-w-0 gap-x-3", centered ? "items-center" : "items-start")}>
          <div className="min-w-0 flex-1">
            {target ? (
              target.href === undefined ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  {...(target as ComponentProps<"button">)}
                  className={cn(text, press)}
                >
                  {name}
                </button>
              ) : (
                <a {...target} className={cn(text, press)}>
                  {name}
                </a>
              )
            ) : (
              <div className={text}>{name}</div>
            )}
            {centered ? detailLine : null}
          </div>
          {end || expanded !== undefined || menu ? (
            <div
              className={cn(
                "relative flex h-5 max-w-3/5 shrink-0 items-center justify-end gap-2 text-xs text-muted-foreground",
                target && "pointer-events-none [&_:is(a,button)]:pointer-events-auto",
                menu &&
                  (menuShown
                    ? "pe-6"
                    : "group-has-focus-visible/row:pe-6 group-hover/row:pe-6 has-[[data-popup-open]]:pe-6 pointer-coarse:pe-6"),
              )}
            >
              {end}
              {expanded !== undefined ? (
                <ChevronRightIcon
                  aria-hidden
                  className={cn(
                    "-me-0.5 size-4 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                    expanded && "rotate-90",
                  )}
                />
              ) : null}
              {menu ? (
                <span
                  className={cn(
                    "absolute end-0 -me-1 flex",
                    !menuShown &&
                      "opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100",
                  )}
                >
                  {menu}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        {centered ? null : detailLine}
      </div>
      {/* A child may turn out to have nothing to show. */}
      {children ? <div className={cn(IN_LINE, "pt-0.5 pb-1.5 empty:hidden")}>{children}</div> : null}
    </div>
  );
}

/**
 * One setting: its name, what is true of it on this task, and its control. What it does is behind the info button. On a
 * read-only board only the control is off, so the rest can still be read.
 */
export function SettingRow({
  name,
  info,
  detail,
  below,
  children,
  ...group
}: {
  name: string;
  info?: ReactNode;
  detail?: ReactNode;
  /** Something wrong with it, under the whole row. */
  below?: ReactNode;
  children: ReactNode;
} & Omit<ComponentProps<"div">, "children">) {
  return (
    <OneRow
      role="group"
      aria-label={name}
      {...group}
      name={
        info ? (
          <span className="flex items-center gap-1">
            {name}
            <span className="flex h-5 opacity-0 group-hover/row:opacity-100 group-has-focus-visible/row:opacity-100 has-[[data-popup-open]]:opacity-100 pointer-coarse:opacity-100">
              <InfoHover label={`About ${name}`}>{info}</InfoHover>
            </span>
          </span>
        ) : (
          name
        )
      }
      detail={detail}
      end={<EditingControls>{children}</EditingControls>}
    >
      {below}
    </OneRow>
  );
}

/** Something that is in the way: only the sign is yellow, so the words stay easy to read. */
export function WarningLine({ children }: { children: ReactNode }) {
  return (
    <span className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
      <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warning-foreground" />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </span>
  );
}

/** Names a second part of a section, under a hairline. With `onToggle` it folds that part. */
export function PartHeading({
  id,
  title,
  count,
  end,
  open,
  onToggle,
  first = false,
  controls,
}: {
  id?: string;
  title: ReactNode;
  count?: number;
  end?: ReactNode;
  open?: boolean;
  onToggle?: () => void;
  first?: boolean;
  controls?: string;
}) {
  const label = (
    <>
      {title}
      {count === undefined ? null : <span className="ps-1.5 font-normal tabular-nums">{count}</span>}
    </>
  );
  return (
    <div className={cn("ms-6", !first && "mt-2 border-t border-border/50 pt-2")}>
      <div className="relative flex min-h-7 items-center justify-between gap-3 text-xs text-muted-foreground">
        <h4 id={id} className={cn("min-w-0 font-medium", onToggle ? "truncate" : "wrap-anywhere")}>
          {onToggle ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={controls}
              onClick={onToggle}
              className="cursor-pointer outline-none after:absolute after:inset-y-0 after:end-0 after:-start-6 after:rounded-md hover:text-foreground focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "absolute top-1/2 -start-6 size-4 -translate-y-1/2 transition-transform duration-150 motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
              {label}
            </button>
          ) : (
            label
          )}
        </h4>
        {end}
      </div>
    </div>
  );
}

/** "+ Add link" and the like, as the last row of a list. */
export const ADD_ROW =
  "-mx-2 grid min-h-8 w-[calc(100%+1rem)] cursor-pointer grid-cols-[1rem_minmax(0,1fr)] items-center gap-x-2 rounded-lg px-2 text-start text-sm text-muted-foreground outline-none hover:bg-foreground/4 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64 [&_svg]:size-4";

/** A mark (`StatusMark`) and a word: how something that runs is doing. */
export function StateWord({ mark, tone, children }: { mark: ReactNode; tone: string; children: ReactNode }) {
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5", tone)}>
      {mark}
      {children}
    </span>
  );
}
