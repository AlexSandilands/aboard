import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog";
import type { Loadable } from "~/lib/loadable.logic";
import { LoadFailed } from "./LoadFailed";

/**
 * A dialog from a script loaded when it first opens, and there from then on, so it keeps its state and its closing
 * animation. While the script can't be loaded, a small dialog says so in its place, with Try again. Not `React.lazy`,
 * which remembers a failed load for good and hands it to the page's error screen.
 */
export function LazyDialog<Script>({
  page,
  open,
  onClose,
  title,
  failedTitle,
  children,
}: {
  page: Loadable<Script>;
  open: boolean;
  onClose: () => void;
  title: string;
  failedTitle: string;
  children: (script: Script) => ReactNode;
}) {
  const [script, setScript] = useState(() => page.script);
  const [state, setState] = useState<"loading" | "failed" | "retrying">("loading");
  const settle = useEffectEvent(() => {
    setScript(() => page.script);
    setState("failed");
  });
  const wanted = open && !script && state !== "failed";
  useEffect(() => {
    if (wanted) void Promise.resolve(page.load()).then(settle);
  }, [wanted, page]);
  if (script) return children(script);
  return (
    <Dialog open={open && state !== "loading"} onOpenChange={(next) => !next && onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <LoadFailed title={failedTitle} retrying={state === "retrying"} onRetry={() => setState("retrying")} />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
