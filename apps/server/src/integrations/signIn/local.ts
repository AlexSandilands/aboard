import type { SignInProvider } from "./types.ts";

// The sign-in of a Cortex for this computer only (`local`, ADR 0041): there is none. The guard lets a caller on this
// computer in as the owner, so a browser that asks to sign in is sent back to the board, and no code ever comes back.

export function createLocalProvider(): SignInProvider {
  return {
    authorizationUrl: () => "/",
    exchange: () => Promise.reject(new Error("Nobody signs in to this server: it lets in whoever is on its computer")),
  };
}
