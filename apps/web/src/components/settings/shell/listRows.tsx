import { EllipsisIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { Menu, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";

// Lists of things on a settings page (the server's boards, its devices): a row has one obvious button, and the rest in its menu.

export const ListRows = ({ children, label }: { children: ReactNode; label: string }) => (
  <ul aria-label={label} className="m-0 flex list-none flex-col divide-y divide-border/50 p-0">
    {children}
  </ul>
);

/** A row's icon on its tile. */
export const ListTile = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span
    aria-hidden
    className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/6 text-foreground/80 dark:bg-foreground/8"
  >
    <Icon className="size-4" />
  </span>
);

export function ListRow({
  icon,
  title,
  tag,
  line,
  note,
  action,
  menu,
}: {
  icon?: ReactNode;
  title: string;
  tag?: ReactNode;
  line: ReactNode;
  /**
   * What went wrong with it, in full under the line, which is cut off instead. On a phone it has the row's whole width,
   * under the button and menu, or a long one is a column of single words.
   */
  note?: ReactNode;
  action?: ReactNode;
  menu?: ReactNode;
}) {
  return (
    <li className={cn("flex min-h-14 items-center gap-3 px-3 py-2 sm:px-4", note && "flex-wrap sm:flex-nowrap")}>
      {icon}
      <div className="min-w-0 flex-1">
        {/* On a phone the tag goes under a name it has no room beside. */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <span className="max-w-full truncate text-sm font-medium" title={title}>
            {title}
          </span>
          {tag ? <span className="flex shrink-0">{tag}</span> : null}
        </span>
        <p className="text-xs text-muted-foreground tabular-nums sm:truncate">{line}</p>
        {note ? <div className="max-sm:hidden">{note}</div> : null}
      </div>
      {action}
      {menu ? (
        <Menu>
          <MenuTrigger
            render={<Button size="icon-sm" variant="ghost-muted" aria-label={`More for ${title}`} />}
            className="pointer-coarse:size-10"
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">{menu}</MenuPopup>
        </Menu>
      ) : null}
      {note ? <div className="w-full sm:hidden">{note}</div> : null}
    </li>
  );
}

/** A line above a page's sections, there only while it has something for the user to do. */
export function LineCard({
  icon: Icon,
  tone = "info",
  title,
  line,
  children,
}: {
  icon: LucideIcon;
  tone?: "info" | "warning";
  title: string;
  line: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border bg-card px-3 py-2.5 sm:flex-nowrap sm:px-4">
      <span
        aria-hidden
        className={cn(
          "inline-flex size-7 shrink-0 items-center justify-center rounded-lg",
          tone === "info"
            ? "bg-info/12 text-info-foreground dark:bg-info/20"
            : "bg-warning/12 text-warning-foreground dark:bg-warning/20",
        )}
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 basis-48">
        <h2 className="text-sm font-medium text-foreground">{title}</h2>
        <p className="text-xs break-words text-muted-foreground tabular-nums">{line}</p>
      </div>
      {children}
    </div>
  );
}
