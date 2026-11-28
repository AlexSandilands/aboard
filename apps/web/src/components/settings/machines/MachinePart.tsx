import type { ReactNode, Ref } from "react";

/** One titled part of an open machine. `ref` lets the row bring it into view. */
export function Part({
  title,
  action,
  children,
  ref,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={ref}
      className="flex scroll-mt-4 flex-col gap-2 border-t border-border/50 px-3 py-3 first:border-t-0 sm:px-4"
    >
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
        {action}
      </div>
      {children}
    </div>
  );
}

export const Hint = ({ children }: { children: ReactNode }) => (
  <p className="text-xs text-muted-foreground">{children}</p>
);
