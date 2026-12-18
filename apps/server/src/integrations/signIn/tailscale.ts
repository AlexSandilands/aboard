import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Context } from "hono";
import { addressKind } from "../../http/addresses.ts";
import { peerAddress } from "../../http/guard.ts";
import type { HeaderSignIn } from "./types.ts";

// Signing in behind `tailscale serve` (docs/features/cortex.md#tailscale): Tailscale has signed the device in to the
// tailnet already. Who that is comes from tailscaled itself, never from the `Tailscale-User-Login` header: any program on
// this computer can send that header over loopback (M2). tailscaled keeps a map of the local connections `serve` opens
// for tailnet peers, so its LocalAPI `whois` on this request's own peer address names the peer's login, and names
// nobody for a connection some other program opened. The owner is the login `OWNER_EMAIL` names.

/** What tailscaled says of the connection from `address`; null when it knows none, or can't be asked. */
export type TailnetWhois = (address: string) => Promise<{ login: string | null } | null>;

const run = promisify(execFile);

/** `tailscale whois --json`, which asks the LocalAPI on every platform the CLI runs on. */
export const whoisWithCli: TailnetWhois = async (address) => {
  try {
    const { stdout } = await run("tailscale", ["whois", "--json", address], { timeout: 5_000 });
    const found = JSON.parse(stdout) as { Node?: { Tags?: string[] }; UserProfile?: { LoginName?: string } };
    // A tagged device is no person's, whatever profile the tailnet shows for it.
    if (found.Node?.Tags?.length) return { login: null };
    const login = found.UserProfile?.LoginName?.trim();
    return { login: login && login !== "tagged-devices" ? login : null };
  } catch {
    return null;
  }
};

/** The address and port this request's connection came from, as `whois` takes it. */
function peerOf(c: Context): string | null {
  const address = peerAddress(c);
  const env = c.env as { incoming?: { socket?: { remotePort?: number } } } | undefined;
  const port = env?.incoming?.socket?.remotePort;
  if (address === null || port === undefined || addressKind(address) !== "loopback") return null;
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

export const createTailscaleProvider = (whois: TailnetWhois = whoisWithCli): HeaderSignIn => ({
  kind: "header",
  async identify(c) {
    // From this computer only: `serve` connects over loopback (the guard checked its other headers already).
    const peer = peerOf(c);
    if (peer === null) return null;
    const login = (await whois(peer))?.login ?? null;
    // Tailscale checked the login itself: that is what signing in to the tailnet is.
    return login ? { email: login, emailVerified: true } : null;
  },
});
