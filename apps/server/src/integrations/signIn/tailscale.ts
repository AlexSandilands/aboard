import { tailnetLogin } from "../../http/proxy.ts";
import type { HeaderSignIn } from "./types.ts";

// Signing in behind `tailscale serve` (docs/features/cortex.md#tailscale): Tailscale has signed the device in to the
// tailnet already, and names its login on every request. The owner is the login `OWNER_EMAIL` names.

export const createTailscaleProvider = (): HeaderSignIn => ({
  kind: "header",
  identify(c) {
    const login = tailnetLogin(c, "tailscale");
    // Tailscale checked the login itself: that is what signing in to the tailnet is.
    return login ? { email: login, emailVerified: true } : null;
  },
});
