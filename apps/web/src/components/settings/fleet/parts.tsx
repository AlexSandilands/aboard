import type { ReactNode, Ref } from "react";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { InfoHover } from "../shell/settingsLayout";
import type { BadgeTone } from "./fleet.logic";

// The pieces an open machine on the Cortex page is made of, shared by its parts.

const CALLOUT_TONES = {
  success: "bg-success/8 dark:bg-success/16",
  error: "bg-destructive/8 dark:bg-destructive/16",
  warning: "bg-warning/8 dark:bg-warning/16",
} as const;

export function Callout({ tone, children }: { tone: keyof typeof CALLOUT_TONES; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-2 rounded-lg px-3 py-2.5 text-sm", CALLOUT_TONES[tone])}>{children}</div>
  );
}

/** One titled part of an open machine. `ref` lets the row bring it into view; `info` opens from an icon after the title. */
export function Part({
  id,
  title,
  action,
  info,
  infoLabel,
  children,
  ref,
}: {
  /** The settings search's target, when it points here. */
  id?: string;
  title: string;
  action?: ReactNode;
  info?: ReactNode;
  infoLabel?: string;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      id={id}
      ref={ref}
      className="flex scroll-mt-4 flex-col gap-2 border-t border-border/50 px-3 py-3 first:border-t-0 sm:px-4"
    >
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-1">
          <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
          {info ? <InfoHover label={infoLabel ?? `More about ${title}`}>{info}</InfoHover> : null}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

export const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-xs text-muted-foreground">{children}</p>
);

export function ToneBadge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return <Badge variant={tone}>{children}</Badge>;
}
