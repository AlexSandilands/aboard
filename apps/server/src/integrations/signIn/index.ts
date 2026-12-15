import type { SignInConfig } from "../../signInConfig.ts";
import { createLocalProvider } from "./local.ts";
import { createOidcProvider } from "./oidc.ts";
import { createStandInProvider } from "./standIn.ts";
import { createTailscaleProvider } from "./tailscale.ts";
import type { SignInProvider } from "./types.ts";
import { createWorkosProvider } from "./workos.ts";

export function createSignInProvider({ provider }: Pick<SignInConfig, "provider">): SignInProvider {
  switch (provider.kind) {
    case "workos":
      return createWorkosProvider(provider);
    case "oidc":
      return createOidcProvider(provider);
    case "tailscale":
      return createTailscaleProvider();
    case "passkey":
      // The server's own pages (http/routes/passkeys.ts).
      return { kind: "ceremony" };
    case "local":
      return createLocalProvider();
    case "stand-in":
      return createStandInProvider();
  }
}
