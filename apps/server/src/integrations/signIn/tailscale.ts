import { cameThroughServe } from "./serveSocket.ts";
import type { HeaderSignIn } from "./types.ts";

// Signing in behind `tailscale serve` (docs/features/cortex.md#tailscale): Tailscale has signed the device in to the
// tailnet already, and serve names its login in `Tailscale-User-Login`, removing any copy the client sent. It reaches
// the server on a socket only the server's user opens (integrations/signIn/serveSocket.ts), so the header is believed on that socket
// alone: over loopback any program on this computer could send it (M2). serve names nobody for a tagged device or a
// request through Funnel. The owner is the login `OWNER_EMAIL` names.

export const createTailscaleProvider = (): HeaderSignIn => ({
  kind: "header",
  identify(c) {
    if (!cameThroughServe(c)) return null;
    const login = c.req.header("tailscale-user-login")?.trim();
    // Tailscale checked the login itself: that is what signing in to the tailnet is.
    return login ? { email: login, emailVerified: true } : null;
  },
});
