import {
  BoardName,
  PROJECT_MOVES_PATH,
  type BoardList,
  type Project,
  type ProjectMoveInput,
  type ProjectMovePreview,
  type ProjectMovePreviewInput,
  type ProjectMoveResult,
} from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRightLeftIcon } from "lucide-react";
import { useId, useState } from "react";
import { BoardDot } from "~/components/boards/BoardDot";
import { nameProblem, newBoardColor } from "~/components/boards/boards.logic";
import { HueSwatches } from "~/components/labels/HueSwatches";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { api } from "~/lib/api";
import { clearSettledError, currentAnswer } from "~/lib/request.logic";
import { goToBoard } from "~/state/boards";
import { Hint } from "../fleet/parts";
import {
  existingWhy,
  firstTarget,
  folderLines,
  moveTargets,
  moveTo,
  movesLine,
  previewBoard,
  previewNotes,
  requiredInto,
  resultLine,
  shownRefusals,
  type MoveTarget,
} from "./moveProject.logic";

const NEW = "new";

/**
 * Moves a project, with its tasks, to another board of the server or to a new one (docs/features/project-moves.md).
 * It asks the server what the move would do first, and moves only when nothing stands in the way.
 */
export function MoveProjectDialog({
  project,
  board: chosenBoard,
  list,
  onClose,
}: {
  project: Project;
  /** The board to offer first, when the move was asked for with one (a folder's remote whose project is there). */
  board?: string;
  list: BoardList;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<MoveTarget>(() => firstTarget(list, chosenBoard));
  const [name, setName] = useState("");
  const [color, setColor] = useState(() => newBoardColor(list));
  // The owner's answer to "put its tasks into the project there?"; null until they choose to.
  const [chosenInto, setChosenInto] = useState<string | null>(null);
  const nameId = useId();
  const boards = moveTargets(list);
  const board = previewBoard(target);

  const move = useMutation({
    mutationFn: (input: ProjectMoveInput) => api<ProjectMoveResult>(PROJECT_MOVES_PATH, { body: input }),
  });
  const done = move.data;
  const ask = (into: string | null) => ({
    queryKey: ["projectMovePreview", project.id, board, into] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<ProjectMovePreview>(`${PROJECT_MOVES_PATH}/preview`, {
        body: { projectId: project.id, board, into } satisfies ProjectMovePreviewInput,
        signal,
      }),
    staleTime: 0,
  });
  // After the move the project is gone from here, and there is nothing left to preview.
  const asking = !done && !move.isPending;
  const plain = useQuery({ ...ask(null), enabled: asking });
  // A project there that the tasks can only go into is chosen for the owner; the preview is asked again with it.
  const forced = chosenInto === null ? requiredInto(plain.data) : null;
  const into = chosenInto ?? forced;
  const intoPreview = useQuery({ ...ask(into), enabled: asking && into !== null });
  const preview = into === null ? plain : intoPreview;
  const refusals = preview.data ? shownRefusals(preview.data, into) : [];
  const newName = target.kind === "new" ? (nameProblem(name, list.boards) ?? null) : null;
  const nameReady = target.kind !== "new" || (BoardName.safeParse(name).success && newName === null);
  const ready = currentAnswer(preview) && refusals.length === 0 && nameReady && !move.isPending && !done;

  const pick = (value: string) => {
    setChosenInto(null);
    clearSettledError(move);
    setTarget(value === NEW ? { kind: "new" } : { kind: "board", id: value });
  };
  const submit = () => {
    if (ready) move.mutate({ projectId: project.id, to: moveTo(target, { name, color }), into });
  };
  const items = [
    ...boards.map((b) => ({ value: b.id, label: b.name, color: b.color })),
    { value: NEW, label: "New board…", color: null },
  ];

  return (
    <Dialog open onOpenChange={(next) => !next && !move.isPending && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          {/* Clear of the close button, which sits over the title's end at a phone's width. */}
          <DialogTitle className="pe-6">
            {done ? `Moved ${project.title}` : `Move ${project.title} to another board`}
          </DialogTitle>
          <DialogDescription>
            {done
              ? "Its old numbers and links here lead to it there."
              : "With all its tasks and their history. Each keeps its number when it's free there."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4 text-sm">
          {done ? (
            <MoveDone result={done} />
          ) : (
            // Locked while it moves: an edit then would send a second move.
            <fieldset disabled={move.isPending} className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground/80">Board</span>
                <Select
                  items={items}
                  value={target.kind === "new" ? NEW : target.id}
                  onValueChange={(next) => next && pick(next)}
                  disabled={move.isPending}
                >
                  <SelectTrigger size="sm" aria-label="Board">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        <span className="flex items-center gap-2">
                          {item.color === null ? null : <BoardDot color={item.color} />}
                          {item.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {target.kind === "new" ? (
                <div className="flex flex-col gap-3 rounded-lg border px-3 py-3">
                  <div className="flex min-w-0 flex-col gap-1">
                    <label htmlFor={nameId} className="text-xs font-medium text-foreground/80">
                      New board&apos;s name
                    </label>
                    <div className="flex items-center gap-2">
                      <BoardDot color={color} className="size-3" />
                      <Input
                        id={nameId}
                        size="sm"
                        autoFocus
                        autoComplete="off"
                        maxLength={60}
                        value={name}
                        placeholder={project.title}
                        aria-invalid={newName !== null}
                        onChange={(e) => {
                          setName(e.target.value);
                          clearSettledError(move);
                        }}
                        onKeyDown={(e) => e.key === "Enter" && submit()}
                      />
                    </div>
                    {newName ? (
                      <p role="alert" className="text-xs text-destructive-foreground">
                        {newName}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground/80">Colour</span>
                    <HueSwatches hue={color} onPick={setColor} />
                  </div>
                </div>
              ) : null}
              <PreviewBody
                preview={preview.data}
                loading={preview.isFetching && !preview.data}
                error={preview.error?.message ?? null}
                onRetry={() => void preview.refetch()}
                locked={move.isPending}
                into={into}
                forced={forced !== null}
                onInto={(next) => {
                  clearSettledError(move);
                  setChosenInto(next);
                }}
              />
              {move.error ? (
                <Alert variant="error">
                  <AlertTitle>Couldn&apos;t move it</AlertTitle>
                  <AlertDescription>{move.error.message}</AlertDescription>
                </Alert>
              ) : null}
            </fieldset>
          )}
        </DialogPanel>
        <DialogFooter>
          {done ? (
            <>
              <Button size="sm" variant="outline" onClick={onClose}>
                Stay here
              </Button>
              <Button size="sm" onClick={() => goToBoard(done.board)}>
                Open {done.board.name}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="outline" disabled={move.isPending} onClick={onClose}>
                Cancel
              </Button>
              <Button size="sm" disabled={!ready} onClick={submit}>
                {move.isPending ? <Spinner className="size-3.5" /> : <ArrowRightLeftIcon />}
                {move.isPending ? "Moving…" : "Move project"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function PreviewBody({
  preview,
  loading,
  error,
  onRetry,
  locked,
  into,
  forced,
  onInto,
}: {
  preview: ProjectMovePreview | undefined;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  /** While the move is sent: a switch isn't a form control, so the fieldset doesn't lock it. */
  locked: boolean;
  into: string | null;
  forced: boolean;
  onInto: (into: string | null) => void;
}) {
  if (error) {
    return (
      <Alert variant="error">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0">{error}</span>
          <Button size="sm" variant="outline" disabled={loading} onClick={onRetry}>
            Try again
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!preview || loading) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner className="size-3.5" /> Working out what moves…
      </p>
    );
  }
  const refusals = shownRefusals(preview, into);
  const notes = previewNotes(preview);
  const board = preview.to ? `“${preview.to.name}”` : "the new board";
  return (
    <div className="flex flex-col gap-3">
      <p>
        <span className="font-medium">Moves {movesLine(preview)}</span>{" "}
        <span className="text-muted-foreground">
          from &ldquo;{preview.from.name}&rdquo; to {board}.
        </span>
      </p>
      {preview.existing ? (
        <div className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium">Put its tasks into &ldquo;{preview.existing.title}&rdquo;</span>
            <span className="text-xs text-muted-foreground">
              {board} has a project that {existingWhy(preview.existing.why)}.{" "}
              {forced || preview.existing.required
                ? "The tasks can only go into it, and it keeps its own name and settings."
                : "Leave this off to keep them apart, as a project of their own."}
            </span>
          </div>
          <Switch
            aria-label={`Put its tasks into ${preview.existing.title}`}
            checked={into === preview.existing.id}
            disabled={preview.existing.required || locked}
            onCheckedChange={(checked) => onInto(checked ? preview.existing!.id : null)}
          />
        </div>
      ) : null}
      {refusals.map((refusal) => (
        <Alert key={refusal.kind} variant="warning">
          <AlertTitle>{refusal.message}</AlertTitle>
          {refusal.items.length > 0 ? (
            <AlertDescription>
              <Itemized items={refusal.items} />
            </AlertDescription>
          ) : null}
        </Alert>
      ))}
      {notes.length > 0 ? (
        <ul className="flex flex-col gap-2 text-xs">
          {notes.map((note) => (
            <li key={note.title} className="flex flex-col gap-0.5">
              <span className="text-foreground/90">{note.title}</span>
              {note.items.length > 0 ? <Itemized items={note.items} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** A preview's list, behind its count: the counts come first, the names one click deeper. */
function Itemized({ items }: { items: ReadonlyArray<string> }) {
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer">{items.length === 1 ? "1 item" : `${items.length} items`}</summary>
      <ul className="list-disc pl-4">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </details>
  );
}

function MoveDone({ result }: { result: ProjectMoveResult }) {
  const folders = folderLines(result);
  return (
    <div className="flex flex-col gap-2">
      <p>{resultLine(result)}</p>
      {folders.length > 0 ? (
        <>
          <Hint>Each machine&apos;s folder for it:</Hint>
          <ul className="list-disc pl-4 text-xs text-muted-foreground">
            {folders.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
