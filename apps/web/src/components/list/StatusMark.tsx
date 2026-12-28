import type { TaskStatus } from "@repo/contracts";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

const ring = (className: string, dashed = false) => (
  <circle
    cx="10"
    cy="10"
    r="7.6"
    fill="none"
    strokeWidth="1.8"
    strokeDasharray={dashed ? "2.4 2.37" : undefined}
    className={className}
  />
);

/** The fuller the circle, the further the task. Told apart by shape, so not by colour alone. */
const ART: Record<TaskStatus, ReactNode> = {
  backlog: ring("stroke-muted-foreground", true),
  planned: ring("stroke-muted-foreground"),
  in_progress: (
    <>
      {ring("stroke-primary")}
      <path d="M10 10V5.4A4.6 4.6 0 0 1 10 14.6Z" className="fill-primary" />
    </>
  ),
  review: (
    <>
      {ring("stroke-info")}
      <path d="M10 10V5.4A4.6 4.6 0 1 1 5.4 10Z" className="fill-info" />
    </>
  ),
  done: (
    <>
      <circle cx="10" cy="10" r="8.5" className="fill-success" />
      <path
        d="m6.4 10.3 2.4 2.4 4.8-5"
        fill="none"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-background"
      />
    </>
  ),
};

/** A status as a small circle: in the list's rows, its results and its Move menu. Decorative: name the status beside it. */
export function StatusMark({ status, className }: { status: TaskStatus; className?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden className={cn("size-4 shrink-0", className)}>
      {ART[status]}
    </svg>
  );
}
