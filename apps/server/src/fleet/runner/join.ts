import { ApiErrorBody, BRAND, FLEET_JOIN_PATH, JoinInfo, JoinResult, type JoinInput } from "@repo/contracts";
import { safeBoardAddresses } from "../shared/addresses.ts";

// The machine's side of joining a board with a short code (docs/features/fleet.md#joining-with-a-code, ADR 0031). It only
// gets the credential: `<id>-server connect` keeps it for the runner, and anything else on the machine may do the same.

/** Why a machine couldn't join, in a sentence that says what to do. */
export class JoinError extends Error {}

const TIMEOUT_MS = 10_000;

export interface JoinRequest extends Omit<JoinInput, "credential"> {
  /** Throws when this machine may not join the board with that instance id. Asked before the code is sent. */
  admit: (instanceId: string) => void;
  /** The credential this machine has for the board with that instance id, if any: it proves a join again. */
  credential?: (instanceId: string) => string | null;
}

/** Swaps `code` for a credential at the board at `url`. Throws a JoinError, or a FleetClientError for an unsafe address. */
export async function joinBoard(
  url: string,
  { code, machine, admit, credential }: JoinRequest,
): Promise<JoinResult & { protocolVersion: number }> {
  const found = await findBoard(url);
  admit(found.info.instanceId);
  const current = credential?.(found.info.instanceId) ?? null;

  let res: Response;
  try {
    res = await ask(found.origin, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, machine, ...(current ? { credential: current } : {}) } satisfies JoinInput),
    });
  } catch {
    // The board may have taken the code before the answer got lost, so it isn't worth a second try.
    throw new JoinError("The board didn't answer, and the code may be used up. Make a new one there and try again.");
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const refused = ApiErrorBody.safeParse(body);
    throw new JoinError(refused.success ? refused.data.error.message : `The board answered ${res.status}.`);
  }
  const result = JoinResult.safeParse(body);
  if (!result.success) throw new JoinError("The board's answer makes no sense to this version. Update the older one.");
  return { ...result.data, protocolVersion: found.info.protocolVersion };
}

/** Never follows a redirect: it would carry the code to an address nobody checked. */
const ask = (origin: string, init: RequestInit = {}) =>
  fetch(`${origin}${FLEET_JOIN_PATH}`, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });

/** Which board answers at `url`, and at which of its addresses. Uses no code. */
export async function findBoard(url: string): Promise<{ origin: string; info: JoinInfo }> {
  for (const origin of await safeBoardAddresses(url)) {
    const res = await ask(origin).catch(() => null);
    if (!res) continue;
    const info = JoinInfo.safeParse(await res.json().catch(() => null));
    if (!res.ok || !info.success || info.data.id !== BRAND.id) {
      throw new JoinError(
        `No ${BRAND.name} board that takes a code answers at ${origin} (it answered ${res.status}). ` +
          "Is the address right, and the board up to date?",
      );
    }
    return { origin, info: info.data };
  }
  throw new JoinError(
    `Nothing answers at ${url}. Is the board running, and open to this machine? Its Add machine window says which ` +
      "address to use.",
  );
}
