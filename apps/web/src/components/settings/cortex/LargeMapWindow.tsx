// The Cortex map in a window over the Settings one, the same size, with a picked machine's settings over it. The map itself is the page's one,
// moved here (`MapSlot`).
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { APP_WINDOW_FRAME_CLASS, AppWindowViewport } from "~/components/layout/AppRouteModal";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import type { Size } from "./mapLayout.logic";

/** Where the map is: its element moves into the slot that is mounted. */
export function MapSlot({
  host,
  onSize,
  inert,
  className,
}: {
  host: HTMLElement;
  /** Called with the room it has here, before it is painted; keep it the same function. */
  onSize?: (size: Size) => void;
  inert?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    // Moving it again would take the focus from what is in it.
    if (host.parentElement !== el) el.append(host);
    if (!onSize) return;
    const measure = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) onSize({ width: el.clientWidth, height: el.clientHeight });
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [host, onSize]);
  return <div ref={ref} inert={inert} className={className} />;
}

export function LargeMapWindow({
  host,
  onSize,
  tools,
  line,
  settings,
  settingsOf,
  coversAll,
  onBack,
  onCloseSettings,
  onClose,
  children,
}: {
  host: HTMLElement;
  onSize: (size: Size) => void;
  /** Search and filters, once there are enough machines. */
  tools: ReactNode;
  /** Where a move of the server stands, with the window that follows it: one can be started from Cortex's settings here. */
  line: ReactNode;
  /** The settings of what is picked, or null while they are closed. */
  settings: ReactNode;
  /** What they are of, by id. */
  settingsOf: string;
  /** The settings leave nothing of the map to see. */
  coversAll: boolean;
  /** Escape. */
  onBack: () => void;
  onCloseSettings: () => void;
  onClose: () => void;
  /** Windows opened from here, so that Escape is theirs first. */
  children: ReactNode;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const shown = settings !== null;
  // What had the focus goes with the panel, or is behind it: without this the next key would be the page's.
  useEffect(() => {
    if (!popup.current?.contains(document.activeElement) || (shown && coversAll)) popup.current?.focus();
  }, [shown, coversAll]);
  return (
    <DialogPrimitive.Root
      open
      disablePointerDismissal
      onOpenChange={(open, details) => {
        if (open) return;
        details.cancel();
        if (details.reason !== "escape-key") return;
        // Claimed, or the app's own Escape would close Settings underneath as well.
        details.event.preventDefault();
        // A field saves as it loses the focus, which one that is taken away never says.
        if (shown && document.activeElement instanceof HTMLElement) document.activeElement.blur();
        onBack();
      }}
    >
      <DialogPrimitive.Portal>
        <AppWindowViewport onBackdropPress={onClose}>
          <DialogPrimitive.Popup
            ref={popup}
            initialFocus={popup}
            finalFocus={false}
            aria-label="Cortex map"
            // No shadow or backdrop of its own: those of Settings, right behind it, still show.
            className={cn(
              APP_WINDOW_FRAME_CLASS,
              "transition-opacity duration-150 data-starting-style:opacity-0 [html:not([data-panel-animations=true])_&]:transition-none",
            )}
          >
            <header className="flex shrink-0 flex-wrap items-center gap-x-4 border-b ps-4 pe-2 max-sm:wco:pe-(--workspace-native-controls-inset) max-sm:wco-start:ps-(--workspace-native-controls-lead)">
              <h2 className="flex h-12 items-center text-sm font-medium max-sm:flex-1">Cortex</h2>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 not-empty:py-1.5 max-sm:order-last max-sm:basis-full max-sm:not-empty:pt-0">
                {tools}
              </div>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Close the large map"
                title="Close (Esc)"
                onClick={onClose}
              >
                <XIcon />
              </Button>
            </header>
            {line ? <div className="shrink-0 border-b">{line}</div> : null}
            <div className="relative min-h-0 flex-1 overflow-clip">
              <MapSlot host={host} onSize={onSize} inert={shown && coversAll} className="absolute inset-0" />
              {shown ? (
                <section
                  aria-label="Settings"
                  className={cn(
                    "absolute flex flex-col overflow-clip bg-card text-card-foreground",
                    coversAll ? "inset-0" : "inset-y-3 end-3 w-[420px] rounded-2xl border shadow-lg",
                  )}
                >
                  <div className="flex shrink-0 items-center justify-between border-b py-1 ps-4 pe-2 text-xs text-muted-foreground">
                    Settings
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="Close these settings"
                      title="Close (Esc)"
                      onClick={onCloseSettings}
                    >
                      <XIcon />
                    </Button>
                  </div>
                  {/* Another machine's start at the top. */}
                  <div key={settingsOf} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                    {settings}
                  </div>
                </section>
              ) : null}
            </div>
            {children}
          </DialogPrimitive.Popup>
        </AppWindowViewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
