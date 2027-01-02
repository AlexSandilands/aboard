import { networkInterfaces } from "node:os";
import type { JoinAddress } from "@repo/contracts";
import type { Config } from "../config.ts";
import { publicOrigin } from "../signInConfig.ts";
import { addressKind } from "./peers.ts";

// This machine's own addresses, for others to reach it at (ADR 0015).

/** This machine's address on the tailnet, if it has one. */
export function tailnetAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === "IPv4" && !entry.internal && addressKind(entry.address) === "tailnet") return entry.address;
    }
  }
  return null;
}

/**
 * Where a machine connects to this server (docs/features/fleet.md#joining-with-a-code). At home only a tailnet address
 * counts, as plain http is refused at any other (fleetClient.ts); it is given even while the server doesn't listen there,
 * since it is the one to use once it does.
 */
export function joinAddressOf(
  { signIn, port, bind }: Pick<Config, "signIn" | "port"> & Partial<Pick<Config, "bind">>,
  tailnet: () => string | null = tailnetAddress,
): JoinAddress {
  // A Cortex with `local` sign-in has no public address: other computers reach it at this computer's (ADR 0041).
  if (signIn && signIn.provider.kind !== "local")
    return { url: publicOrigin(signIn, port), listens: true, fixed: true };
  const address = tailnet();
  return { url: address && `http://${address}:${port}`, listens: bind === "private", fixed: false };
}
