import {
  MIGRATION_KEEPS,
  NOT_MIGRATED,
  migratedMachineLine,
  migrationProjectLine,
  migrationStageLine,
  type BoardMoveRefusal,
  type MigrationBoard,
  type MigrationPreview,
  type MigrationView,
} from "@repo/contracts";
import { CloudUploadIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useDesktopBoards } from "~/components/desktop/useDesktopBoards";
import { ConfirmDialog } from "~/components/task/ConfirmDialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import { openHref } from "~/lib/t3Links";
import { useBoards } from "~/state/boards";
import {
  useCancelMigration,
  useCurrentMigration,
  useDismissMigration,
  useMachinesAgain,
  useMigrationPreview,
  useRemoveOldBoards,
  useRetryMigration,
  useStartMigration,
} from "~/state/migration";
import { useInCloud } from "~/state/queries";
import { Callout, Hint } from "../fleet/parts";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { blocking, boardCounts, canStartMigration, migrationActions, migrationFraction } from "./migration.logic";
import { cortexAddress, stageLine } from "./moveBoard.logic";

// Settings › Integrations › Boards › Migrate into Cortex (docs/features/board-moves.md#migrating-into-cortex): every
// board of this computer's server moves into a Cortex in one go, with its history. Beside the boards, as it is the
// server's: each board is archived while it moves.

const Refusals = ({ refusals }: { refusals: BoardMoveRefusal[] }) =>
  refusals.map((refusal) => (
    <Callout key={refusal.kind} tone="error">
      <p className="font-medium">{refusal.message}</p>
      {refusal.items.length > 0 ? (
        <ul className="list-disc ps-5 text-xs">
          {refusal.items.map((item) => (
            <li key={item} className="break-words">
              {item}
            </li>
          ))}
        </ul>
      ) : null}
    </Callout>
  ));

const KeptAndLeft = () => (
  <details className="text-xs text-muted-foreground">
    <summary className="cursor-pointer select-none">What else moves, and what stays</summary>
    <p className="mt-1">Everything on each board moves, and beside it:</p>
    <ul className="list-disc ps-5">
      {MIGRATION_KEEPS.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
    <p className="mt-1">It leaves behind:</p>
    <ul className="list-disc ps-5">
      {NOT_MIGRATED.map((item) => (
        <li key={item}>{item}</li>
      ))}
    </ul>
  </details>
);

function BoardPlan({ board }: { board: MigrationBoard }) {
  const combined = board.projects.filter((p) => p.fate === "combined");
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3">
      <p className="break-words">
        <span className="font-medium">{board.board.name}</span>: {boardCounts(board)}
      </p>
      <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
        {board.projects.map((project) => (
          <li key={project.id} className={project.fate === "combined" ? "text-foreground" : "break-words"}>
            {migrationProjectLine(project)}
          </li>
        ))}
      </ul>
      {combined.length > 0 ? (
        <Hint>
          Projects of one repository become one on Cortex, with every task, Logbook entry and automation of both. Their
          tasks keep their numbers.
        </Hint>
      ) : null}
      {board.counts.machineNumbered > 0 ? (
        <Hint>
          {board.counts.machineNumbered === 1 ? "One task" : `${board.counts.machineNumbered} tasks`} numbered on a
          machine (such as #E7) get numbers of the board. Their old numbers still find them.
        </Hint>
      ) : null}
      {board.held.length > 0 ? <Hint>Taken back from their machines first: {board.held.join("; ")}.</Hint> : null}
      {board.missingImages > 0 ? (
        <Callout tone="warning">
          <p>
            {board.missingImages === 1 ? "One image has" : `${board.missingImages} images have`} no file here, so it
            can&apos;t be moved. Its task keeps the link, which won&apos;t open.
          </p>
        </Callout>
      ) : null}
      <Refusals refusals={blocking(board)} />
    </div>
  );
}

function Machines({ preview }: { preview: MigrationPreview }) {
  const machines = preview.machines.filter((m) => m.reach !== "own");
  if (machines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="font-medium">Machines</p>
      <ul className="list-disc ps-5 text-xs text-muted-foreground">
        {machines.map((machine) => (
          <li key={machine.id}>
            {machine.name}:{" "}
            {machine.reach === "connected"
              ? "told to join Cortex once the boards are there"
              : "not connected now, so you connect it to Cortex by hand afterwards"}
          </li>
        ))}
      </ul>
    </div>
  );
}

function MigrateDialog({ onClose, onStarted }: { onClose: () => void; onStarted: (allowUrl: string) => void }) {
  const preview = useMigrationPreview();
  const [typedUrl, setTypedUrl] = useState<string | null>(null);
  const start = useStartMigration();
  const urlId = useId();
  const urlRef = useRef<HTMLInputElement>(null);
  // The last address, else the Cortex the desktop app shows boards from.
  const known = useDesktopBoards()?.boards.cortexUrl ?? null;
  const typed = typedUrl ?? preview.data?.cortexUrl ?? known ?? "";
  const address = cortexAddress(typed);
  const ready = canStartMigration(preview.data, address) && !start.isPending;
  const submit = () => {
    if (!ready || !("url" in address)) return;
    start.mutate(
      { cortexUrl: address.url },
      {
        onSuccess: ({ allowUrl }) => {
          openHref(allowUrl);
          onStarted(allowUrl);
        },
      },
    );
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !start.isPending && onClose()}>
      <DialogPopup className="max-w-xl" initialFocus={urlRef}>
        <DialogHeader>
          <DialogTitle>Migrate into Cortex</DialogTitle>
          <DialogDescription>
            Every board here moves into Cortex with its history, one after the other. Each is turned off here before it
            is copied, so it is never in use on both, and stays here, read-only, until you remove it.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={urlId} className="text-xs font-medium text-foreground/80">
              Cortex address
            </label>
            <Input
              ref={urlRef}
              id={urlId}
              size="sm"
              autoComplete="url"
              inputMode="url"
              placeholder="https://cortex.example.com"
              value={typed}
              aria-invalid={typed !== "" && "problem" in address}
              onChange={(e) => {
                setTypedUrl(e.target.value);
                start.reset();
              }}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            {typed !== "" && "problem" in address ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {address.problem}
              </p>
            ) : null}
          </div>
          {preview.data ? (
            <>
              {preview.data.boards.map((board) => (
                <BoardPlan key={board.board.id} board={board} />
              ))}
              {preview.data.archived.length > 0 ? (
                <Hint>
                  Staying here: {preview.data.archived.join(", ")}. To bring an archived board too, restore it first, in
                  Boards above.
                </Hint>
              ) : null}
              <Machines preview={preview.data} />
            </>
          ) : preview.error ? (
            <p role="alert" className="text-destructive-foreground">
              Couldn&apos;t read the boards. {preview.error.message}
            </p>
          ) : (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Spinner className="size-3.5" /> Reading the boards…
            </p>
          )}
          <KeptAndLeft />
          {start.error ? (
            <p role="alert" className="font-medium text-destructive-foreground">
              {start.error.message}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={start.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button size="sm" disabled={!ready} onClick={submit}>
            {start.isPending ? "Asking Cortex…" : "Continue on Cortex"}
            <ExternalLinkIcon />
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MachineResults({ migration }: { migration: MigrationView }) {
  if (migration.machines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="font-medium">Machines</p>
      <ul className="flex flex-col gap-1 text-xs">
        {migration.machines.map((machine) =>
          machine.command ? (
            <li key={machine.id} className="flex flex-col gap-0.5">
              <span className="break-words">
                {machine.name}: {machine.why ?? "not reached"}. Run this there, with a code from Cortex&apos;s Add
                machine:
              </span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono break-all select-all">{machine.command}</code>
            </li>
          ) : (
            <li key={machine.id} className="text-muted-foreground">
              {migratedMachineLine(machine)}
            </li>
          ),
        )}
      </ul>
    </div>
  );
}

function MigrationProgress({ migration, allowUrl }: { migration: MigrationView; allowUrl: string | null }) {
  const retry = useRetryMigration();
  const cancel = useCancelMigration();
  const again = useMachinesAgain();
  const remove = useRemoveOldBoards();
  const dismiss = useDismissMigration();
  const [removing, setRemoving] = useState(false);
  const can = migrationActions(migration);
  const fraction = migrationFraction(migration);
  const error = retry.error ?? cancel.error ?? again.error ?? remove.error ?? dismiss.error;
  const busy = migration.stage === "moving" || migration.stage === "machines";
  const moved = migration.boards.filter((b) => b.stage === "done");
  return (
    <SettingsRow
      id="integrations.boards.migrate-progress"
      title={<span className="break-all">Into {migration.cortexUrl}</span>}
      description={
        <span role="status" className="flex items-center gap-1.5">
          {busy ? <Spinner className="size-3" /> : null}
          {migrationStageLine(migration)}
        </span>
      }
      control={
        <>
          {can.openCortex && allowUrl ? (
            <Button size="sm" variant="outline" onClick={() => openHref(allowUrl)}>
              Open Cortex <ExternalLinkIcon />
            </Button>
          ) : null}
          {can.retry ? (
            <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate()}>
              Try again now
            </Button>
          ) : null}
          {can.cancel ? (
            <Button size="sm" variant="outline" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
              {cancel.isPending ? "Cancelling…" : "Cancel"}
            </Button>
          ) : null}
          {can.dismiss ? (
            <Button size="sm" variant="ghost" disabled={dismiss.isPending} onClick={() => dismiss.mutate()}>
              Dismiss
            </Button>
          ) : null}
        </>
      }
    >
      <div className="mt-3 flex flex-col gap-3 text-sm">
        {fraction !== null && migration.stage !== "done" ? (
          <div
            role="progressbar"
            aria-label="Migrated"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(fraction * 100)}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${fraction * 100}%` }}
            />
          </div>
        ) : null}
        {migration.stage === "allowing" ? (
          <Hint>
            Say yes on Cortex, signed in as its owner, within ten minutes. One yes moves every board. Your browser comes
            back here to start.
          </Hint>
        ) : null}
        {migration.boards.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {migration.boards.map((board) => (
              <li key={board.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-medium break-words">{board.boardName ?? "A board"}</span>
                {board.stage === "done" && board.newBoard ? (
                  <a className="text-xs underline" href={board.newBoard.url} target="_blank" rel="noreferrer">
                    Open {board.newBoard.name} on Cortex
                  </a>
                ) : (
                  <span className="text-xs text-muted-foreground">{stageLine(board)}</span>
                )}
                {board.error && board.stage !== "done" ? (
                  <p className="w-full text-xs break-words text-destructive-foreground">{board.error}</p>
                ) : null}
                {board.checkouts.length > 0 ? (
                  <div className="w-full text-xs text-muted-foreground">
                    <p>Folders to choose again on Cortex, on this computer&apos;s machine under Projects:</p>
                    <ul className="list-disc pl-4">
                      {board.checkouts.map((line) => (
                        <li key={line} className="break-words">
                          {line}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {migration.error ? (
          <Callout tone="error">
            <p className="break-words">{migration.error}</p>
            <p className="text-xs">
              The boards that didn&apos;t move run here again. Fix what it says and migrate again.
            </p>
          </Callout>
        ) : null}
        <MachineResults migration={migration} />
        {migration.stage === "done" ? (
          <Callout tone="success">
            <p>
              {moved.length === 1 ? "The board is" : `The ${moved.length} boards are`} on Cortex. Connect your agents to
              its address.
            </p>
            <p className="text-xs">
              {migration.oldRemoved
                ? "The old copies here were removed."
                : "The old copies stay here, archived and read-only. Remove them once you have looked the boards over on Cortex."}
            </p>
          </Callout>
        ) : null}
        {can.machinesAgain || can.removeOld ? (
          <div className="flex flex-wrap gap-2">
            {can.machinesAgain ? (
              <Button size="xs" variant="outline" disabled={again.isPending} onClick={() => again.mutate()}>
                {again.isPending ? "Asking the machines…" : "Point the machines again"}
              </Button>
            ) : null}
            {can.removeOld ? (
              <Button size="xs" variant="destructive-outline" onClick={() => setRemoving(true)}>
                Remove old data…
              </Button>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="font-medium text-destructive-foreground">
            {error.message}
          </p>
        ) : null}
      </div>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove the old boards?"
        description={`Deletes the archived copies here of ${moved.map((b) => b.boardName ?? "a board").join(", ")}, with their images. The boards on Cortex stay as they are. This can't be undone.`}
        confirmLabel="Remove"
        onConfirm={() => remove.mutate()}
      />
    </SettingsRow>
  );
}

/** Migrates every board of this computer's server into Cortex, and follows the migration once it has started. */
export function MigrateSection() {
  const inCloud = useInCloud();
  const boards = useBoards();
  const manages = !inCloud && boards.data?.canManage === true;
  const current = useCurrentMigration(manages);
  const [open, setOpen] = useState(false);
  const [allowUrl, setAllowUrl] = useState<string | null>(null);
  if (!manages) return null;
  const migration = current.data ?? null;
  return (
    <SettingsSection id="integrations.boards.migrate" title="Migrate into Cortex">
      {migration ? (
        <MigrationProgress migration={migration} allowUrl={allowUrl} />
      ) : (
        <SettingsRow
          id="integrations.boards.migrate-start"
          title="Move every board here into Cortex"
          description="Once, with all their history: Sail runs, notifications and approvals too. Machines are pointed at Cortex, and the boards here stay, read-only, until you remove them."
          control={
            <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
              <CloudUploadIcon /> Migrate…
            </Button>
          }
        />
      )}
      {open ? (
        <MigrateDialog
          onClose={() => setOpen(false)}
          onStarted={(url) => {
            setAllowUrl(url);
            setOpen(false);
          }}
        />
      ) : null}
    </SettingsSection>
  );
}
