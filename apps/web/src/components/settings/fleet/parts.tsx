import type { ReactNode } from "react";
import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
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

export const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-xs text-muted-foreground">{children}</p>
);

export function ToneBadge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return <Badge variant={tone}>{children}</Badge>;
}
