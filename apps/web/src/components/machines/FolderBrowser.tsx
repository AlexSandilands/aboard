import { CornerLeftUpIcon, FolderIcon, HomeIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useMachineFsBrowse } from "~/state/queries";
import { browsedLabel, browseFrom } from "./folderBrowser.logic";

/**
 * A machine's folders, listed by the machine itself (`fs.browse`): open one to go in, Up to go out, and Use this
 * folder to pick the one shown. Hidden folders are left out, as in the machine's own file picker.
 */
export function FolderBrowser({
  machineId,
  machineName,
  start = "",
  onPick,
  onCancel,
  className,
}: {
  machineId: string;
  machineName: string;
  /** The folder typed already, where it opens; the home folder of the machine's user when empty. */
  start?: string;
  onPick: (path: string) => void;
  onCancel: () => void;
  className?: string;
}) {
  const [dir, setDir] = useState(() => browseFrom(start));
  const browse = useMachineFsBrowse(machineId, dir, true);
  const listing = browse.data;
  return (
    <div className={cn("flex min-w-0 flex-col gap-2 rounded-lg border border-border/70 p-2", className)}>
      <div className="flex min-w-0 items-center gap-1.5">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Up one folder"
          disabled={!listing || listing.parentPath === null}
          onClick={() => listing?.parentPath != null && setDir(listing.parentPath)}
        >
          <CornerLeftUpIcon />
        </Button>
        <Button size="icon-xs" variant="ghost" aria-label={`${machineName}'s home folder`} onClick={() => setDir("")}>
          <HomeIcon />
        </Button>
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={listing?.path}>
          {browsedLabel(listing, machineName)}
        </span>
        {browse.isFetching ? <Spinner className="size-3 shrink-0" /> : null}
      </div>
      {browse.error ? (
        <p role="alert" className="px-1 text-xs break-words text-destructive-foreground">
          {browse.error.message}
        </p>
      ) : !listing ? (
        <p role="status" className="px-1 text-xs text-muted-foreground">
          Asking {machineName} for its folders…
        </p>
      ) : listing.entries.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">No folders in here.</p>
      ) : (
        <ScrollArea scrollFade className="max-h-48">
          <ul className="flex flex-col" aria-label={`Folders in ${listing.path}`}>
            {listing.entries.map((entry) => (
              <li key={entry.fullPath}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => setDir(entry.fullPath)}
                >
                  <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate">{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </ScrollArea>
      )}
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="xs" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
          Use this folder
        </Button>
      </div>
    </div>
  );
}
