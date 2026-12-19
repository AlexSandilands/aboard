import type { NoSignIn } from "./types.ts";

// The sign-in of a Cortex for this computer only (`local`, ADR 0041): there is none. The guard lets a caller on this
// computer in as the owner, so a browser that asks to sign in is sent back to the board.

export const createLocalProvider = (): NoSignIn => ({ kind: "none" });
