import { useCallback, useState } from "react";
import { toastManager } from "~/components/ui/toast";
import { stillHere } from "~/lib/leavingPage";

/** Waits for the page that says this browser is signed out, once the form was sent. Rejects, saying so, if none comes. */
export async function signedOut(): Promise<void> {
  if (await stillHere()) return;
  const title = "Cortex didn't answer";
  toastManager.add({ type: "error", title, description: "This browser may still be signed in. Try again." });
  throw new Error(title);
}

/** For a Sign out button in its own form: busy from the click until the page that says so is there. */
export function useSigningOut() {
  const [busy, setBusy] = useState(false);
  const onSubmit = useCallback(() => {
    setBusy(true);
    const stop = () => setBusy(false);
    signedOut().then(stop, stop);
  }, []);
  return { busy, onSubmit };
}
