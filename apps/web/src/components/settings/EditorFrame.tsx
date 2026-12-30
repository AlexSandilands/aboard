import type { ComponentProps, ReactNode } from "react";
import { cn } from "~/lib/utils";

/** The parts of an editor (a custom automation's, a recurring rule's) on its settings sub-page. */

export function EditorHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex flex-col gap-2 px-3 pb-4 sm:px-4", className)} {...props} />;
}

export function EditorTitle({ children }: { children: ReactNode }) {
  return <h1 className="font-semibold text-xl leading-none">{children}</h1>;
}

export function EditorPanel({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn("space-y-4 rounded-xl border border-border/60 bg-card-faint-40 p-4 shadow-xs/5", className)}
      {...props}
    />
  );
}

export function EditorFooter({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("flex flex-col-reverse gap-2 pt-4 sm:flex-row sm:justify-end", className)} {...props} />;
}
