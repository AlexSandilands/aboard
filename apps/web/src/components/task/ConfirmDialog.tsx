import { type ReactNode, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";

/**
 * Small destructive confirmation (T3 confirm-dialog shape). When `onConfirm` returns a promise it stays open, busy, until
 * that is done, and lets the user try again when it fails; whatever made the promise says why.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void | Promise<unknown>;
  /** Options between the description and the buttons, e.g. a switch. */
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    const done = onConfirm();
    if (done) {
      setBusy(true);
      const ok = await done.then(
        () => true,
        () => false,
      );
      setBusy(false);
      if (!ok) return;
    }
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !busy) && onOpenChange(next)}>
      <DialogPopup showCloseButton={false} className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children ? <DialogPanel>{children}</DialogPanel> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" disabled={busy} />}>Cancel</DialogClose>
          <Button variant="destructive" busy={busy} onClick={() => void confirm()}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
