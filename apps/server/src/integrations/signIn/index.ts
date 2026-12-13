import type { SignInConfig } from "../../signInConfig.ts";
import { createStandInProvider } from "./standIn.ts";
import type { SignInProvider } from "./types.ts";
import { createWorkosProvider } from "./workos.ts";

export const createSignInProvider = ({ provider }: Pick<SignInConfig, "provider">): SignInProvider =>
  provider.kind === "workos" ? createWorkosProvider(provider) : createStandInProvider();
