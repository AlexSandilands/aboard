// Several projects at once: folders ticked in a machine's list, or repository addresses where this browser has no
// folders to list (docs/features/setup-guide.md#the-steps).
import type { Machine } from "@repo/contracts";
import { CheckIcon, ChevronRightIcon, CornerLeftUpIcon, FolderGit2Icon, FolderIcon } from "lucide-react";
import { useId, useState } from "react";
import { useAddProject } from "~/components/command/useFolderBrowse";
import { addedFolderToast } from "~/components/command/addProject.logic";
import { MachinePicker } from "~/components/machines/MachinePicker";
import { useThisComputerInstanceId } from "~/components/settings/fleet/thisComputer";
import { listWords } from "~/components/settings/fleet/fleet.logic";
import { BlurInput } from "~/components/settings/shell/BlurInput";
import { SettingsNote } from "~/components/settings/shell/settingsLayout";
import { CardGroup } from "~/components/shared/CardGroup";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { ApiError } from "~/lib/api";
import { cn } from "~/lib/utils";
import { useHoldsDraft } from "~/lib/drafts";
import { useFleet } from "~/state/fleet";
import { useBoard, useMachineFsBrowse } from "~/state/queries";
import {
  type AddressLines,
  type FolderRow,
  folderLine,
  folderRows,
  folderToAdd,
  readAddresses,
  searchRows,
  startFolder,
  type ToAdd,
  wrongToSay,
} from "./addProjects.logic";

/** So many folders and the list has a search. */
const SEARCH_FROM = 12;

export interface NotAdded {
  name: string;
  reason: string;
}

/** Adds one project after another: one that can't be added doesn't stop the rest, and is answered with why. */
export function useAddProjects() {
  const add = useAddProject();
  const [busy, setBusy] = useState(false);
  return {
    busy,
    addAll: async (projects: readonly ToAdd[]): Promise<NotAdded[]> => {
      setBusy(true);
      const failed: NotAdded[] = [];
      for (const { name, input } of projects) {
        try {
          const added = await add.mutateAsync(input);
          // Its folder may not have become its checkout, which the user should know of.
          if (added.note) toastManager.add(addedFolderToast(added));
        } catch (error) {
          // Added elsewhere meanwhile is as good as added here.
          if (error instanceof ApiError && error.code === "CONFLICT") continue;
          failed.push({ name, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      setBusy(false);
      return failed;
    },
  };
}

interface PickerProps {
  picked: readonly ToAdd[];
  onPicked: (picked: ToAdd[]) => void;
  /** Sail works in them, so a folder with no repository says what that means. */
  sail: boolean;
  disabled: boolean;
}

/** A machine's folders with a tick box each. A folder's arrow opens it, for projects kept a level down. */
export function FolderTicks({ picked, onPicked, sail, disabled }: PickerProps) {
  const machines = useFleet().data?.machines;
  const here = useThisComputerInstanceId();
  const [chosen, setChosen] = useState<string | null>(null);
  const own = machines?.find((m) => m.instanceId === here) ?? machines?.find((m) => m.thisComputer);
  const machine = machines?.find((m) => m.id === chosen) ?? own ?? null;
  return (
    <div className="space-y-2">
      {machines && machines.length > 1 ? (
        <MachinePicker
          value={machine?.id ?? null}
          onChange={(id) => {
            setChosen(id);
            onPicked([]);
          }}
          label="The computer whose folders to list"
          disabled={disabled}
        />
      ) : null}
      {machine ? (
        <Folders key={machine.id} machine={machine} {...{ picked, onPicked, sail, disabled }} />
      ) : (
        <CardGroup>
          <SettingsNote>{machines ? "This computer isn't connected yet." : "Asking for the folders…"}</SettingsNote>
        </CardGroup>
      )}
    </div>
  );
}

function Folders({ machine, picked, onPicked, sail, disabled }: PickerProps & { machine: Machine }) {
  const projects = useBoard().data?.projects ?? [];
  const home = useMachineFsBrowse(machine.id, "", true);
  const [opened, setOpened] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const dir = opened ?? (home.data ? startFolder(home.data) : null);
  const browse = useMachineFsBrowse(machine.id, dir ?? "", dir !== null);
  const inputId = useId();
  const listing = browse.data;
  const rows = listing ? folderRows(listing, machine.id, projects) : [];
  const long = rows.length > SEARCH_FROM;
  const shown = long ? searchRows(rows, query) : rows;
  const error = home.error ?? browse.error;
  const open = (path: string) => {
    setOpened(path);
    setQuery("");
  };
  const homePath = home.data?.path;
  /** Home as `~`, which the machine reads the same. */
  const short = (path: string) =>
    homePath && (path === homePath || /^[\\/]/.test(path.slice(homePath.length))) && path.startsWith(homePath)
      ? `~${path.slice(homePath.length)}`
      : path;
  const toggle = (row: FolderRow) => {
    const one = folderToAdd(machine.id, row.path);
    const others = picked.filter((p) => p.input.onMachine?.folder !== row.path);
    onPicked(others.length < picked.length ? others : [...picked, one]);
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-col gap-1.5">
        <label htmlFor={inputId} className="text-xs font-medium text-foreground/80">
          Folders in
        </label>
        <div className="flex gap-1.5">
          <BlurInput
            id={inputId}
            size="sm"
            font="mono"
            spellCheck={false}
            className="min-w-0 flex-1"
            value={short(listing?.path ?? dir ?? "~")}
            onSave={(next) => (next.trim() ? open(next.trim()) : false)}
          />
          <Button
            size="icon-sm"
            variant="outline"
            aria-label="Up one folder"
            title="Up one folder"
            disabled={!listing || listing.parentPath === null}
            onClick={() => listing?.parentPath != null && open(listing.parentPath)}
          >
            <CornerLeftUpIcon />
          </Button>
        </div>
      </div>
      {long ? (
        <Input
          size="sm"
          type="search"
          placeholder={`Search ${rows.length} folders`}
          aria-label="Search the folders"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      ) : null}
      <CardGroup className="overflow-hidden">
        {error ? (
          <p role="alert" className="px-3 py-3 text-xs break-words text-destructive-foreground sm:px-4">
            {error.message}
          </p>
        ) : !listing ? (
          <p role="status" className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <Spinner className="size-3" /> Asking {machine.name} for its folders…
          </p>
        ) : shown.length === 0 ? (
          <SettingsNote>{query ? "No folder matches." : "No folders in here."}</SettingsNote>
        ) : (
          <div
            role="group"
            aria-label="Project folders"
            className={cn("[&>*+*]:border-t [&>*+*]:border-border/50", long && "max-h-72 overflow-y-auto")}
          >
            {shown.map((row) => (
              <Folder
                key={row.path}
                row={row}
                sail={sail}
                ticked={picked.some((p) => p.input.onMachine?.folder === row.path)}
                disabled={disabled}
                onToggle={() => toggle(row)}
                onOpen={row.path === listing.path ? null : () => open(row.path)}
              />
            ))}
          </div>
        )}
      </CardGroup>
    </div>
  );
}

function Folder({
  row,
  sail,
  ticked,
  disabled,
  onToggle,
  onOpen,
}: {
  row: FolderRow;
  sail: boolean;
  ticked: boolean;
  disabled: boolean;
  onToggle: () => void;
  /** Null for the folder that is open. */
  onOpen: (() => void) | null;
}) {
  const Icon = row.git ? FolderGit2Icon : FolderIcon;
  const added = row.project !== null;
  const on = added || ticked;
  return (
    <div className={cn("flex items-center", on && !added && "bg-accent/60")}>
      <button
        type="button"
        role="checkbox"
        aria-checked={on}
        disabled={added || disabled}
        onClick={onToggle}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:px-4",
          added ? "opacity-64" : "not-disabled:cursor-pointer not-disabled:hover:bg-muted/25",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded border [&_svg]:size-3",
            on ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background",
          )}
        >
          {on ? <CheckIcon /> : null}
        </span>
        <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{row.name}</span>
          <span className="block text-xs break-words text-muted-foreground">{folderLine(row, sail)}</span>
        </span>
      </button>
      {onOpen ? (
        <Button
          size="icon-sm"
          variant="ghost-muted"
          className="me-2 sm:me-3"
          aria-label={`Open ${row.name}`}
          title={`Folders in ${row.name}`}
          onClick={onOpen}
        >
          <ChevronRightIcon />
        </Button>
      ) : null}
    </div>
  );
}

/** Repository addresses, one a line, where there are no folders to list. */
export function RepositoryAddresses({
  onRead,
  disabled,
}: {
  onRead: (lines: AddressLines) => void;
  disabled: boolean;
}) {
  const projects = useBoard().data?.projects ?? [];
  const [text, setText] = useState("");
  useHoldsDraft(text.trim() !== "");
  const [left, setLeft] = useState(false);
  const inputId = useId();
  const { there, wrong } = readAddresses(text, projects);
  const said = wrongToSay(text, wrong, left);
  return (
    <div className="space-y-2">
      <label htmlFor={inputId} className="block text-xs font-medium text-foreground/80">
        Repository addresses, one on each line
      </label>
      <Textarea
        id={inputId}
        spellCheck={false}
        className="font-mono"
        placeholder={"github.com/you/app\nyou/website"}
        disabled={disabled}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setLeft(false);
          onRead(readAddresses(event.target.value, projects));
        }}
        onBlur={() => setLeft(true)}
      />
      {there.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {listWords(there)} {there.length === 1 ? "is" : "are"} added already.
        </p>
      ) : null}
      {/* Its room is kept: it comes as the box is left, and mustn't move the button from under the press that left it. */}
      <p role="status" className="min-h-4 text-xs break-words text-warning-foreground">
        {said.length > 0 ? `Not a repository address: ${listWords(said)}. Correct or remove it.` : null}
      </p>
    </div>
  );
}
