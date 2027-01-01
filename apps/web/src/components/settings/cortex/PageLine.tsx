import type { ReactNode } from "react";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** A line above the map and the list: something about the whole page, with the one thing to do about it. */
export function PageLine({
  id,
  icon,
  title,
  line,
  action,
  children,
  role,
}: {
  id?: SettingId;
  icon: ReactNode;
  title: ReactNode;
  line?: ReactNode;
  action?: ReactNode;
  /** Under the words, as wide as the line: a command, or how far something is. */
  children?: ReactNode;
  role?: "status";
}) {
  return (
    <div id={id} role={role} className="scroll-mt-4 px-3 py-2.5 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          aria-hidden
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-info/12 text-info-foreground dark:bg-info/20 [&_svg]:size-4"
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1 basis-52">
          <span className="block text-sm font-medium [overflow-wrap:anywhere] text-foreground">{title}</span>
          {line ? (
            <span className="block text-xs [overflow-wrap:anywhere] text-muted-foreground tabular-nums">{line}</span>
          ) : null}
        </span>
        {action ? <span className="flex shrink-0 items-center gap-1.5 max-sm:ms-10">{action}</span> : null}
      </div>
      {children ? <div className="mt-2.5 ms-10">{children}</div> : null}
    </div>
  );
}
