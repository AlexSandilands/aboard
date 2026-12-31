import {
  AgentSessionRef,
  fleetLinkStatusPath,
  isRunningSession,
  linkMachineOf,
  LINK_STATUS_MAX,
  LinkStatusReply,
  type AgentSessionSnapshot,
  type LinkStatusRequest,
  type T3ThreadSnapshot,
  type TaskLink,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import type { Services } from "../../services/types.ts";
import { sessionKey } from "../../integrations/agents/agentSessions.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";

// Session and thread links that name a machine this server doesn't have (docs/features/agent-sessions.md): a board
// brought here, or restored, keeps the ids its links had, and a runner set up anew has another. Nothing would ever read
// them, so the machine of the same name is asked, and a link is put on it only when it has that very session or thread.

/** How long a machine that couldn't be asked, or whose T3 Code couldn't, is left before it is asked again. */
export const REPAIR_RETRY_MS = 10 * 60_000;

export interface LinkRepair {
  /** A pass of the machine's link found it connected: asked about the lost links once per time it comes up. */
  connected(machineId: string): void;
  /** Tasks came back from a backup, whose links nothing here has asked about: every machine is asked again. */
  restored(): void;
  stop(): void;
  /** Settles once every ask going has ended; for tests. */
  idle(): Promise<void>;
}

type AgentLink = Extract<TaskLink, { kind: "agent_session" | "t3_thread" }>;

/**
 * What was read, as of long after the work: Cortex reads it again only while the machine holds the task (an epic's and
 * a Planned task's, whenever the machine is there), so one that says an agent is at work would say so for good, and keep a finished task
 * from going back. As a released task's (services/machines/holds.ts).
 */
const quietSession = ({ lastActivityAt: _waitedSince, ...snapshot }: AgentSessionSnapshot): AgentSessionSnapshot =>
  isRunningSession(snapshot.status) ? { ...snapshot, status: "unknown" } : snapshot;
const AT_WORK: ReadonlySet<T3ThreadSnapshot["status"]> = new Set(["working", "waiting", "input", "approval"]);
const quietThread = (snapshot: T3ThreadSnapshot): T3ThreadSnapshot =>
  AT_WORK.has(snapshot.status) ? { ...snapshot, status: "idle" } : snapshot;

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function createLinkRepair(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "request">;
  bus: Pick<EventBus, "subscribe">;
  log?: Logger;
  now?: () => number;
}): LinkRepair {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  /** Per machine that is up: when to ask it again, or null once it has answered for everything. */
  const asked = new Map<string, number | null>();
  const running = new Map<string, Promise<void>>();

  const isConnected = (machineId: string): boolean =>
    deps.fleet.list().machines.some((m) => m.id === machineId && m.connection === "connected");

  const restored = () => asked.clear();
  const unsubscribe = deps.bus.subscribe((event) => {
    if (event.type === "board.reset") restored();
    if (event.type === "fleet.changed") {
      for (const id of asked.keys()) if (!isConnected(id)) asked.delete(id);
    }
  });

  /** The links with no status whose machine isn't one of this server's, and may be this one. */
  const lostOn = (machineId: string): AgentLink[] => {
    const s = deps.services();
    const links = s.links.unreadAgents();
    if (links.length === 0) return [];
    const machine = s.fleet.get(machineId);
    const known = new Set(s.fleet.list().map((m) => m.instanceId));
    // One with no machine was on the computer of a board server, which is this one's if any here is.
    const { thisComputer } = s.machineTrust.of(machine);
    return links.filter((link): link is AgentLink => {
      if (link.kind !== "agent_session" && link.kind !== "t3_thread") return false;
      const on = link.ref.machine;
      return on ? !known.has(on.id) && sameName(on.name, machine.name) : thisComputer;
    });
  };

  /** Asks the machine about every lost link, in pages. False when some are still to ask about. */
  async function repair(machineId: string): Promise<boolean> {
    const lost = lostOn(machineId);
    if (lost.length === 0) return true;
    const s = deps.services();
    const { instanceId, name } = s.fleet.get(machineId);
    const machine = { id: instanceId, name };
    // One the machine would refuse would cost the others their answer.
    const sessions = lost.flatMap((link) => {
      const ref = link.kind === "agent_session" ? AgentSessionRef.safeParse(link.ref) : null;
      return ref?.success ? [{ link, ref: ref.data }] : [];
    });
    const threads = new Map<string, AgentLink[]>();
    for (const link of lost) {
      if (link.kind !== "t3_thread" || !link.ref.threadId || link.ref.threadId.length > 200) continue;
      threads.set(link.ref.threadId, [...(threads.get(link.ref.threadId) ?? []), link]);
    }
    const threadIds = [...threads.keys()];
    let found = 0;
    let whole = true;
    for (let at = 0; at < Math.max(sessions.length, threadIds.length); at += LINK_STATUS_MAX) {
      const page = sessions.slice(at, at + LINK_STATUS_MAX);
      const body: LinkStatusRequest = {
        sessions: page.map(({ ref }) => ref),
        threads: threadIds.slice(at, at + LINK_STATUS_MAX),
        find: true,
      };
      const readAt = s.links.readStamp();
      const res = await deps.fleet.request(machineId, fleetLinkStatusPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      const reply = LinkStatusReply.parse(await res.json());
      if (body.threads.length > 0 && reply.threadsUnread) whole = false;
      const put = (link: AgentLink, snapshot: AgentSessionSnapshot | T3ThreadSnapshot) => {
        if (deps.services().links.foundOn(link.id, { was: linkMachineOf(link), machine, snapshot, readAt })) found++;
      };
      // Every session has a status, one the machine never heard of too: only `found` says it is there.
      // By harness too: two may have used one id, and only one of them has its session there.
      const there = new Map(
        reply.sessions.flatMap(({ found: has, harness, sessionId, snapshot }) =>
          has && harness ? [[sessionKey({ harness, sessionId: sessionId.toLowerCase() }), snapshot]] : [],
        ),
      );
      for (const { link, ref } of page) {
        const snapshot = there.get(sessionKey(ref));
        if (snapshot) put(link, quietSession(snapshot));
      }
      for (const { threadId, snapshot } of reply.threads) {
        for (const link of threads.get(threadId) ?? []) {
          // By environment too: another T3 Code's thread may have the id, and can't be opened from this one.
          if (link.kind === "t3_thread" && link.ref.environmentId === reply.environmentId) {
            put(link, quietThread(snapshot));
          }
        }
      }
    }
    if (found > 0) logInfo(log, "fleet", `found ${found} linked session(s) and thread(s) on ${name}`);
    return whole;
  }

  return {
    connected(machineId) {
      if (running.has(machineId) || !isConnected(machineId)) return;
      const next = asked.get(machineId);
      if (next === null || (next !== undefined && now() < next)) return;
      // Before the ask: a restore or a drop meanwhile forgets it, and it is asked again.
      const due = now() + REPAIR_RETRY_MS;
      asked.set(machineId, due);
      const ask = async () => {
        try {
          if ((await repair(machineId)) && asked.get(machineId) === due) asked.set(machineId, null);
        } catch (error) {
          log.warn(`[fleet] couldn't ask a machine about its linked sessions: ${messageOf(error)}`);
        } finally {
          running.delete(machineId);
        }
      };
      // Started a moment later, so it is listed before it can end and take itself off.
      running.set(machineId, Promise.resolve().then(ask));
    },
    restored,
    stop: unsubscribe,
    async idle() {
      while (running.size > 0) await Promise.all(running.values());
    },
  };
}
