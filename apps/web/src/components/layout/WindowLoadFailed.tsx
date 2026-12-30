import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import { LoadFailed } from "./LoadFailed";

/** In place of a window whose script couldn't be loaded, so the click that opened it isn't left without an answer. */
export function WindowLoadFailed({
  open,
  title,
  retrying,
  onRetry,
  onClose,
}: {
  open: boolean;
  title: string;
  retrying: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <LoadFailed title="Couldn't load this window" retrying={retrying} onRetry={onRetry} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
