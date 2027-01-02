import { parseProjectScope } from "@repo/contracts";
import { useEffect, useState, type FormEvent } from "react";
import { isEmptyView } from "~/components/board/boardFilters.logic";
import { useBoardFilterParams } from "~/components/board/boardNavigation";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { useProjectIds } from "~/state/queries";
import { useDialogs } from "~/state/ui";
import { useSavedViews, useViewActions } from "~/state/views";
import { OnlyForProjects, useOnlyForProjects } from "./OnlyForProjects";
import { viewNameError } from "./views.logic";

/** Names a new saved view (the board's filters as they are now), or edits one's name and projects. Opened by `useDialogs`. */
export function ViewDialog() {
  const dialog = useDialogs((s) => s.viewDialog);
  const close = useDialogs((s) => s.closeViewDialog);
  return (
    <Dialog open={dialog !== null} onOpenChange={(open) => !open && close()}>
      <DialogPopup className="max-w-md">{dialog ? <ViewForm dialog={dialog} onDone={close} /> : null}</DialogPopup>
    </Dialog>
  );
}

function ViewForm({
  dialog,
  onDone,
}: {
  dialog: NonNullable<ReturnType<typeof useDialogs.getState>["viewDialog"]>;
  onDone: () => void;
}) {
  const views = useSavedViews();
  const params = useBoardFilterParams();
  const actions = useViewActions();
  const editing = dialog.kind === "edit" ? views.find((v) => v.id === dialog.viewId) : undefined;
  const [name, setName] = useState(editing?.name ?? "");
  // The view may be deleted while its dialog is open (another browser).
  useEffect(() => {
    if (dialog.kind === "edit" && !editing) onDone();
  }, [dialog.kind, editing, onDone]);
  const order = useProjectIds();
  // A view's own projects, or the board's to tie it to, also when none of its own exist any more. A view of nothing but
  // such projects keeps them, so that changing its name changes only that. Kept from the start, as the saved view changes
  // in the cache before the dialog closes.
  const [start] = useState(() => {
    const saved = editing?.filters;
    const keeps =
      parseProjectScope(saved?.project, order).length > 0 || (saved && isEmptyView({ ...saved, project: undefined }));
    const own = keeps ? saved?.project : undefined;
    return { filters: { ...(editing?.filters ?? params), project: own ?? params.project }, tied: own !== undefined };
  });
  const choice = useOnlyForProjects(start.filters, start.tied);
  const error = name.trim() ? viewNameError(views, name, editing?.id) : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (viewNameError(views, name, editing?.id)) return;
    const done = () => {
      onDone();
      toastManager.add({ type: "success", title: "View saved" });
    };
    if (editing) actions.edit(editing.id, name, choice.filters, done);
    else actions.save(name, choice.filters, done);
  };

  return (
    <form onSubmit={submit} className="contents">
      <DialogHeader>
        <DialogTitle>{editing ? "Edit view" : "Save view"}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <Input
          autoFocus
          nativeInput
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          placeholder="Name"
          aria-label="View name"
          aria-invalid={error !== null}
        />
        {error ? <p className="mt-1.5 text-xs text-destructive-foreground">{error}</p> : null}
        <div className="mt-3 empty:hidden">
          <OnlyForProjects choice={choice} />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" type="button" />}>Cancel</DialogClose>
        <Button type="submit" busy={actions.pending} disabled={actions.pending || !name.trim() || error !== null}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
