import type { SignInConfig } from "../../signInConfig.ts";
import { createLocalProvider } from "./local.ts";
import { createStandInProvider } from "./standIn.ts";
import type { SignInProvider } from "./types.ts";
import { createWorkosProvider } from "./workos.ts";

export function createSignInProvider({ provider }: Pick<SignInConfig, "provider">): SignInProvider {
  if (provider.kind === "workos") return createWorkosProvider(provider);
  return provider.kind === "local" ? createLocalProvider() : createStandInProvider();
}
