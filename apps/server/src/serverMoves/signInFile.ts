import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { brandEnv, type ServerMoveSignIn } from "@repo/contracts";
import { readPrivateJson, writePrivateJson } from "../privateFile.ts";

// How the Cortex a server move brought to a joined machine signs in (ADR 0043). The machine's service starts its Cortex
// with `local` sign-in (machineService.ts `localCortexEnv`); one the owner moved here answers at an address of its own
// instead, as the move's wizard said. Kept in the runner's data dir beside the service's switches, private, as it holds
// the cookie secret and any provider's secret.

const FILE = "cortex-sign-in.json";

export interface StoredSignIn extends ServerMoveSignIn {
  cookieSecret: string;
}

export const signInFilePath = (runnerHome: string): string => join(runnerHome, FILE);

export function writeSignInFile(runnerHome: string, signIn: StoredSignIn): void {
  writePrivateJson(signInFilePath(runnerHome), signIn);
}

export function removeSignInFile(runnerHome: string): void {
  rmSync(signInFilePath(runnerHome), { force: true });
}

/** The variables the file stands for, over the service's own; none when there is no file. */
export function signInFileEnv(runnerHome: string): Record<string, string> {
  const path = signInFilePath(runnerHome);
  if (!existsSync(path)) return {};
  const stored = readPrivateJson(path) as StoredSignIn | null;
  if (!stored) return {};
  return signInEnv(stored);
}

export function signInEnv(signIn: StoredSignIn): Record<string, string> {
  // With the secret the copy's secrets were sealed under, so this host doesn't fall back to the one it keeps itself.
  if (signIn.kind === "local") {
    return { [brandEnv("SIGN_IN")]: "local", [brandEnv("COOKIE_SECRET")]: signIn.cookieSecret };
  }
  const host = URL.parse(signIn.publicUrl)?.hostname ?? "";
  // Behind `tailscale serve`, which says who is at the browser: the only way a tailnet address reaches it. Any other
  // address is served by the https proxy the wizard asks for on that machine, which sends Caddy's headers: without
  // PROXY every request through it would be refused for its forwarding headers.
  const tailnet = signIn.kind === "tailscale" || host.endsWith(".ts.net");
  const env: Record<string, string> = {
    [brandEnv("SIGN_IN")]: signIn.kind,
    [brandEnv("PUBLIC_URL")]: signIn.publicUrl,
    [brandEnv("COOKIE_SECRET")]: signIn.cookieSecret,
    ...(signIn.ownerEmail ? { [brandEnv("OWNER_EMAIL")]: signIn.ownerEmail } : {}),
    [brandEnv("PROXY")]: tailnet ? "tailscale" : "caddy",
    [brandEnv("BIND")]: "loopback",
  };
  if (signIn.oidc) {
    env[brandEnv("OIDC_ISSUER")] = signIn.oidc.issuer;
    env[brandEnv("OIDC_CLIENT_ID")] = signIn.oidc.clientId;
    env[brandEnv("OIDC_CLIENT_SECRET")] = signIn.oidc.clientSecret;
  }
  if (signIn.workos) {
    env[brandEnv("WORKOS_API_KEY")] = signIn.workos.apiKey;
    env[brandEnv("WORKOS_CLIENT_ID")] = signIn.workos.clientId;
  }
  return env;
}
