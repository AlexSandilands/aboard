import type { FleetResponse, JoinAddress } from "./fleet.ts";
import { runnerConnectCommand, runnerInstallCommand } from "./runnerInstall.ts";

// The lines that join a machine with a code (docs/features/fleet.md#joining-with-a-code), as Add machine and
// `machines add` give them.

/**
 * The address a machine can connect to, from what is typed: a full URL, or a bare address given `http://`, as its
 * origin, which `connect` takes. Null when it is neither.
 */
export function joinUrlFrom(typed: string): string | null {
  // This package runs where there is no `URL`. A login in the address is left out, as an origin has none.
  const [, scheme = "http:", host, port] =
    /^(?:(https?:)\/\/)?(?:[^\s/?#@]*@)?(\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}._-]+)(?::(\d{1,5}))?(?:[/?#]\S*)?$/iu.exec(
      typed.trim(),
    ) ?? [];
  if (!host || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) return null;
  const protocol = scheme.toLowerCase();
  const usual = port === undefined || Number(port) === (protocol === "https:" ? 443 : 80);
  return `${protocol}//${host.toLowerCase()}${usual ? "" : `:${port}`}`;
}

/**
 * Whether a code would be of use: the board has to answer at the address. One that listens on its own computer only
 * still does through an https address put in front of it.
 */
export const canJoinAt = (url: string | null, address: JoinAddress): url is string =>
  url !== null && (address.listens || url.startsWith("https:"));

export interface JoinCommands {
  /** Installs the runner where it is missing, and joins. Null for a server with no release to install: run from source. */
  install: string | null;
  /** Joins a machine that has the runner. */
  connect: string;
}

/** The commands to run on the machine: only with a code, at an address it can reach (`canJoinAt`). */
export function joinCommands(
  url: string | null,
  fleet: Pick<FleetResponse, "joinAddress" | "version" | "releaseAvailable" | "releaseUrl">,
  code: { code: string } | null,
  base: string,
): JoinCommands | null {
  if (!code || !canJoinAt(url, fleet.joinAddress)) return null;
  const join = { url: `${url}${base}`, code: code.code };
  return {
    install: fleet.releaseAvailable
      ? // The server's version, not this page's: a tab stays open across an update of the server.
        runnerInstallCommand(fleet.version, { baseUrl: fleet.releaseUrl, join })
      : null,
    connect: runnerConnectCommand(join),
  };
}
