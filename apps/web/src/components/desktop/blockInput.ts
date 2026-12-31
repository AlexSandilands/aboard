import { toastManager } from "~/components/ui/toast";

const INPUT = ["keydown", "beforeinput", "paste", "drop"] as const;
/** A server on this computer or nearby has the next page before anybody reads that it is on its way. */
const SAY_AFTER_MS = 500;

/** Takes no input on this page, until the function it returns is called. */
export function blockInput(): () => void {
  const { body, activeElement: focused } = document;
  const refuse = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of INPUT) window.addEventListener(type, refuse, true);
  if (focused instanceof HTMLElement) focused.blur();
  body.inert = true;
  let toast: string | null = null;
  const timer = setTimeout(() => {
    toast = toastManager.add({ type: "loading", title: "Opening another board…", timeout: 0 });
  }, SAY_AFTER_MS);
  return () => {
    clearTimeout(timer);
    if (toast) toastManager.close(toast);
    body.inert = false;
    for (const type of INPUT) window.removeEventListener(type, refuse, true);
    if (focused instanceof HTMLElement && focused.isConnected) focused.focus({ preventScroll: true });
  };
}
