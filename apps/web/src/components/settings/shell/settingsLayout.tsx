// Adapted from T3 Code (apps/web/src/components/settings/SettingsGroup.tsx, settingsLayout.tsx,
// FoldedSettingsSection.tsx), MIT — see NOTICE.
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  InfoIcon,
  Undo2Icon,
} from "lucide-react";
import { type ComponentPropsWithoutRef, type ReactNode, useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import type { InputProps } from "~/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import { useSettingsNav } from "~/state/ui";
import { useOpenSettings } from "./settingsNavigation";

/** Shared settings card surface, with separators between rows. */
export function SettingsGroup({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 [&>*+*]:border-t [&>*+*]:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
        className,
      )}
    />
  );
}

/** One section of a page: the anchor links to it scroll to. `id` is its stable id from `SETTINGS_GROUPS`. */
export function SettingsSubsection({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div id={id} className="scroll-mt-4 space-y-6">
      {children}
    </div>
  );
}

export type StatusTone = "success" | "warning" | "danger" | "muted";

const DOT_TONES: Record<StatusTone, string> = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/40",
};

/** A small coloured dot for an integration's state; `label` is read out and shown on hover. */
export function StatusDot({ tone, label, className }: { tone: StatusTone; label: string; className?: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn("inline-block size-2 shrink-0 rounded-full", DOT_TONES[tone], className)}
    />
  );
}

/**
 * Detail that matters but would crowd a row (setup steps, how something is matched), behind an info button next to
 * the row's title. Opens on hover, and on click or Enter, so it works from the keyboard and on touch.
 */
export function InfoHover({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        aria-label={label}
        className="inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="top" className="max-w-80 text-xs leading-relaxed">
        {children}
      </PopoverPopup>
    </Popover>
  );
}

/** The muted heading above a card: an optional status before the title, an optional action at the end. */
export function SettingsSectionHeader({
  title,
  status,
  headerAction,
}: {
  title: string;
  /** Shown before the title, e.g. a StatusDot. */
  status?: ReactNode;
  headerAction?: ReactNode;
}) {
  return (
    <div className="flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4">
      <h2 className="flex min-h-7 items-center gap-2 text-sm font-normal text-foreground/70">
        {status}
        {title}
      </h2>
      <div className="flex min-h-7 min-w-7 items-center justify-end">{headerAction}</div>
    </div>
  );
}

/** A titled group of settings rows. Muted headings have no descriptions; copy belongs to rows. */
export function SettingsSection({
  id,
  title,
  status,
  headerAction,
  children,
}: {
  /** A stable id (`<group>.<section>.<part>`) when the group is a target of its own. */
  id?: string;
  title: string;
  status?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4 space-y-2.5">
      <SettingsSectionHeader title={title} status={status} headerAction={headerAction} />
      <SettingsGroup>{children}</SettingsGroup>
    </section>
  );
}

/** A line of muted text in place of rows: loading, an error, nothing to list. */
export function SettingsNote({ children }: { children: ReactNode }) {
  return <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">{children}</p>;
}

/**
 * One setting: title + one short description on the left, the control on the right (stacked on
 * narrow widths). Detail that matters goes in `info` (an info button beside the title) and status
 * details in `status` (a compact line under the description). `children` render full-width below,
 * e.g. an inline folder browser.
 * Controls use `size="sm"` buttons/inputs/selects, per T3's settings tiers.
 */
export function SettingsRow({
  title,
  description,
  info,
  infoLabel,
  status,
  control,
  beside = false,
  resetAction,
  override,
  children,
  className,
  ...rowProps
}: Omit<ComponentPropsWithoutRef<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  /** Longer detail shown in an info popover beside the title. */
  info?: ReactNode;
  /** The info button's accessible name; defaults to "More about <title>" for a string title. */
  infoLabel?: string;
  status?: ReactNode;
  control?: ReactNode;
  /** Keeps the control beside the title on a phone too: for a switch or a tick that means nothing under it. */
  beside?: boolean;
  /** A SettingResetButton beside the title, shown while the setting differs from its default. */
  resetAction?: ReactNode;
  /** On the Projects page, a project's own value: marked, with a reset back to the board's. */
  override?: { onReset: () => void; label: string } | null;
  children?: ReactNode;
}) {
  return (
    <div
      {...rowProps}
      data-slot="settings-row"
      className={cn(
        "@container/settings-row scroll-mt-4 rounded-xl px-3 sm:px-4",
        children ? "pt-3 pb-3" : "py-3",
        className,
      )}
    >
      <div
        className={cn(
          beside ? "flex items-center gap-3" : "flex flex-col gap-3",
          // Without a control (a multiline field's sits in `children`) the title keeps the whole width.
          control &&
            !beside &&
            "@min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8",
        )}
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 flex-wrap items-center gap-x-1.5 gap-y-1">
            <h3 className="min-w-0 text-sm font-medium text-foreground">{title}</h3>
            {info ? (
              <InfoHover label={infoLabel ?? (typeof title === "string" ? `More about ${title}` : "More info")}>
                {info}
              </InfoHover>
            ) : null}
            {resetAction ? (
              <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{resetAction}</span>
            ) : null}
            {override ? <OverrideMarker {...override} /> : null}
          </div>
          {description ? (
            <p className="max-w-xl text-xs leading-normal text-muted-foreground/80">{description}</p>
          ) : null}
          {status ? <div className="min-w-0 pt-0.5 text-xs text-muted-foreground">{status}</div> : null}
        </div>
        {control ? (
          // Stacked under the title it wraps: several buttons don't fit a phone's width beside the settings rail.
          <div
            className={cn(
              "flex shrink-0 items-center gap-2",
              !beside &&
                "w-full min-w-0 flex-wrap @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:flex-nowrap @min-[32rem]/settings-row:justify-end",
            )}
          >
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** "Overridden for this project" beside a row's title, with a reset back to the board's value. */
function OverrideMarker({ onReset, label }: { onReset: () => void; label: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-0.5">
      <Badge variant="info" size="sm" className="truncate">
        Overridden for this project
      </Badge>
      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
        <SettingResetButton label={label} to="the board's" onClick={onReset} />
      </span>
    </span>
  );
}

/**
 * The two widths a control in a settings row has, so the controls of a card line up on the row's right edge: numbers,
 * times and anything with a unit are the first, free text (a model, a path) the second. Full width while the row is
 * stacked (it switches on the row's own width, like SettingsRow's grid), so use them only inside a SettingsRow.
 */
export const SETTINGS_NUMBER_WIDTH = "@min-[32rem]/settings-row:w-36";
export const SETTINGS_TEXT_WIDTH = "@min-[32rem]/settings-row:w-56";
/** Model pickers are wider than text fields: a catalog name plus its effort doesn't fit in w-56. */
export const SETTINGS_PICKER_WIDTH = "@min-[32rem]/settings-row:w-72";

/** Up and down buttons beside a number, for UnitInput's `stepper`. */
export interface NumberStepper {
  /** What the number is, for the buttons' labels ("Rounds per PR"). */
  label: string;
  canUp: boolean;
  canDown: boolean;
  onStep: (direction: 1 | -1) => void;
}

/**
 * A number field with its unit inside the field as a trailing addon (`[ 30 | minutes ]`), at the number width. With a
 * `stepper`, small up and down arrows follow the unit.
 */
export function UnitInput({
  unit,
  stepper,
  className,
  ...props
}: InputProps & { unit?: string; stepper?: NumberStepper }) {
  return (
    <InputGroup className={cn(SETTINGS_NUMBER_WIDTH, className)}>
      <InputGroupInput size="sm" font="mono" inputMode="decimal" {...props} />
      {unit || stepper ? (
        <InputGroupAddon align="inline-end" className={stepper ? "gap-1.5 pe-0.5" : undefined}>
          {unit ? <span className="text-xs text-muted-foreground">{unit}</span> : null}
          {stepper ? <StepperButtons stepper={stepper} /> : null}
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
}

function StepperButtons({ stepper }: { stepper: NumberStepper }) {
  const button = (direction: 1 | -1) => {
    const Icon = direction === 1 ? ChevronUpIcon : ChevronDownIcon;
    const enabled = direction === 1 ? stepper.canUp : stepper.canDown;
    return (
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${direction === 1 ? "Increase" : "Decrease"} ${stepper.label}`}
        disabled={!enabled}
        className="flex h-3 w-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        // Keeps focus where it is, so a click doesn't blur (and save) the input mid-edit.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => stepper.onStep(direction)}
      >
        <Icon aria-hidden className="size-3" />
      </button>
    );
  };
  return (
    <span className="flex flex-col">
      {button(1)}
      {button(-1)}
    </span>
  );
}

/** Puts a setting back to its default; sits beside a row's title (SettingsRow's `resetAction`). */
export function SettingResetButton({
  label,
  to = "default",
  onClick,
}: {
  label: string;
  /** What it goes back to, for a setting that inherits from somewhere other than its default. */
  to?: string;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-micro"
            variant="ghost-muted"
            aria-label={`Reset ${label} to ${to}`}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          >
            <Undo2Icon className="size-3" />
          </Button>
        }
      />
      <TooltipPopup side="top">Reset to {to}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A grouped section that starts closed: the title and a one-line summary in the header, with an optional control
 * (such as the section's own switch) beside it. Opens when it is the target of a settings link.
 */
export function FoldedSettingsSection({
  id,
  title,
  summary,
  control,
  holds,
  children,
}: {
  id: string;
  title: string;
  summary?: ReactNode;
  /** Ids of rows in it that aren't under its own id, for a link to one to open it too. */
  holds?: readonly string[];
  control?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const target = useSettingsNav((s) => s.scrollTarget);
  // A link to the section (or a row in it) lands inside the fold, so open it before the scroll runs.
  const [openedFor, setOpenedFor] = useState<number | null>(null);
  if (
    target &&
    target.nonce !== openedFor &&
    (target.id === id || target.id.startsWith(`${id}.`) || holds?.includes(target.id))
  ) {
    setOpenedFor(target.nonce);
    if (!open) setOpen(true);
  }
  return (
    <section id={id} className="scroll-mt-4">
      <Collapsible open={open} onOpenChange={setOpen} render={<SettingsGroup />}>
        <div className="flex items-center gap-4 px-3 sm:px-4">
          <CollapsibleTrigger className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="shrink-0 text-sm font-medium">{title}</span>
            {summary ? <span className="min-w-0 truncate text-xs text-muted-foreground">{summary}</span> : null}
          </CollapsibleTrigger>
          {control ? <div className="flex shrink-0 items-center">{control}</div> : null}
        </div>
        <CollapsiblePanel>
          <div className="[&>*+*]:border-t [&>*+*]:border-border/50">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}

/** An inline link to another setting: a page, section or row id (see `useOpenSettings`). */
export function SettingsLink({
  to,
  project,
  children,
}: {
  to: string;
  /** The project whose own setting it is, for a row of the Projects page. */
  project?: string;
  children: ReactNode;
}) {
  const openSettings = useOpenSettings();
  return (
    <button
      type="button"
      className="cursor-pointer rounded-sm text-foreground/80 underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() => openSettings(to, project ? { project } : {})}
    >
      {children}
    </button>
  );
}

/** Copies `text` and briefly shows a check. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={label}
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => setCopied(true));
            }}
          >
            {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
          </Button>
        }
      />
      <TooltipPopup side="top">{copied ? "Copied" : label}</TooltipPopup>
    </Tooltip>
  );
}

/** A monospace command line with a copy button, for setup snippets. */
export function CommandSnippet({ command, wrap = false }: { command: string; wrap?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg border border-border/60 bg-muted/40 py-1 ps-2.5 pe-1">
      <code
        className={cn(
          "min-w-0 flex-1 font-mono text-xs text-foreground/90",
          wrap ? "break-words whitespace-pre-wrap" : "overflow-x-auto whitespace-nowrap",
        )}
      >
        {command}
      </code>
      <CopyButton text={command} label="Copy command" />
    </div>
  );
}
