import { AgentHarness, type AppSettings, BoardMcpEntry, providerActive } from "@repo/contracts";
import { z } from "zod";
import type { Core } from "../core.ts";

// What Cortex did in each machine's agent CLIs to let their sessions use the board (docs/features/mcp.md#board-access):
// which entry it added, so only that is ever taken out, and that it was there once, so a board the user removed by hand
// isn't put back. The server's: a machine is one for all its boards, so it is kept by the machine's instance id.

export const BOARD_ACCESS_KEY = "boardAccess";
/**
 * The providers switched on since Cortex connects them by itself. One that was on already at that update isn't in here,
 * and waits for the user's Connect.
 */
export const BOARD_ACCESS_AUTO_KEY = "boardAccessAuto";

/** The installs that joined since Cortex connects a new machine's agents, by instance id: every provider that is on counts. */
export const BOARD_ACCESS_JOINED_KEY = "boardAccessJoined";
/** Where Don't remind me was chosen for a provider, by `instanceId|provider`. */
export const BOARD_ACCESS_QUIET_KEY = "boardAccessQuiet";

const BoardAccessRow = z.object({
  /** `leaving`: switched off, and the machine still has what Cortex added. */
  state: z.enum(["connected", "failed", "leaving"]),
  /** The entry Cortex added; null when the board was there already. */
  added: BoardMcpEntry.nullable(),
  error: z.string().nullable(),
  /** When it was last tried. */
  at: z.string(),
});
export type BoardAccessRow = z.infer<typeof BoardAccessRow>;

const Rows = z.record(z.string(), BoardAccessRow);
const Auto = z.array(AgentHarness);
const Keys = z.array(z.string());

export interface BoardAccessService {
  get(instanceId: string, provider: AgentHarness): BoardAccessRow | null;
  /** Null forgets it, once what Cortex added is out again. */
  set(instanceId: string, provider: AgentHarness, row: BoardAccessRow | null): void;
  /** The providers Cortex connects by itself on every machine that has them. */
  auto(): AgentHarness[];
  /** Whether the install joined since Cortex connects every provider that is on where a machine joins. */
  joined(instanceId: string): boolean;
  /** Whether the provider's troubles on the machine light no dot. */
  quiet(instanceId: string, provider: AgentHarness): boolean;
  setQuiet(instanceId: string, provider: AgentHarness, quiet: boolean): void;
  /** The one thing all the server's boards share, by which what one has under way is known to the others. */
  readonly server: object;
}

/** `boardAccessAuto` after the providers changed: with those switched on, and without those switched off. */
export function autoAfter(
  stored: unknown,
  before: Pick<AppSettings, "providers">,
  after: Pick<AppSettings, "providers">,
): AgentHarness[] {
  const had = Auto.safeParse(stored).data ?? [];
  return AgentHarness.options.filter(
    (p) => providerActive(after, p) && (had.includes(p) || !providerActive(before, p)),
  );
}

/** Keeps that a machine's install joined now, so its agents are connected, as opposed to one there from before that. */
export function recordJoined({ server }: Pick<Core, "server">, instanceId: string): void {
  const joined = Keys.safeParse(server.settings.get(BOARD_ACCESS_JOINED_KEY)).data ?? [];
  if (joined.includes(instanceId)) return;
  server.write(() => server.settings.set(BOARD_ACCESS_JOINED_KEY, [...joined, instanceId]));
}

export function createBoardAccessService(core: Pick<Core, "server" | "repos">): BoardAccessService {
  const { settings } = core.server;
  const rows = () => Rows.safeParse(settings.get(BOARD_ACCESS_KEY)).data ?? {};
  const quiets = () => Keys.safeParse(settings.get(BOARD_ACCESS_QUIET_KEY)).data ?? [];
  const keyOf = (instanceId: string, provider: AgentHarness) => `${instanceId}|${provider}`;
  return {
    get: (instanceId, provider) => rows()[keyOf(instanceId, provider)] ?? null,
    set(instanceId, provider, row) {
      const { [keyOf(instanceId, provider)]: _was, ...others } = rows();
      const next = row === null ? others : { ...others, [keyOf(instanceId, provider)]: row };
      core.server.write(() => settings.set(BOARD_ACCESS_KEY, next));
    },
    auto: () => Auto.safeParse(core.repos.settings.all().get(BOARD_ACCESS_AUTO_KEY)).data ?? [],
    joined: (instanceId) => (Keys.safeParse(settings.get(BOARD_ACCESS_JOINED_KEY)).data ?? []).includes(instanceId),
    quiet: (instanceId, provider) => quiets().includes(keyOf(instanceId, provider)),
    setQuiet(instanceId, provider, quiet) {
      const key = keyOf(instanceId, provider);
      const before = quiets();
      if (before.includes(key) === quiet) return;
      const next = quiet ? [...before, key] : before.filter((k) => k !== key);
      core.server.write(() => settings.set(BOARD_ACCESS_QUIET_KEY, next));
    },
    server: core.server.settings,
  };
}
