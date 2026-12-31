import { AGENT_HARNESSES, taskNumberValue, taskLabel } from "@repo/contracts";
import type { AgentSessionRef, TaskLink } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import {
  condenseTranscriptFile,
  pageEntries,
  redact,
  type TranscriptPage,
  type TranscriptStats,
} from "./claudeTranscript.ts";
import { transcriptPath } from "./claudeSessionTitle.ts";

export interface SessionTranscript {
  taskNumber: number | string;
  sessionId: string;
  label: string | null;
  /** The other linked sessions, described, when none was asked for and the newest was read. */
  otherSessions?: string[];
  stats: TranscriptStats;
  page: TranscriptPage;
}

/** One page of a session's transcript, read where its files are. */
export type TranscriptRead = Pick<SessionTranscript, "stats" | "page">;

/** A session to read: its id and folder, and the machine it ran on when that isn't this one. */
export type TranscriptRef = Pick<AgentSessionRef, "sessionId" | "cwd" | "machine">;

export interface SessionTranscriptReader {
  /**
   * A page of the transcript of a session, found by its id and folder: here, or on the connected machine it ran on. A
   * runner reads its own for the board that asks.
   */
  readSession(ref: TranscriptRef, offset: number): Promise<TranscriptRead>;
  /** The condensed transcript of one Claude Code session linked to the task, a page at a time. */
  read(
    taskId: string,
    input: {
      session?: string | undefined;
      offset?: number | undefined;
      /** Only sessions that ran on this machine (by its id on the board), for a run held to one machine's. */
      machineId?: string | undefined;
    },
  ): Promise<SessionTranscript>;
}

type SessionLink = Extract<TaskLink, { kind: "agent_session" }>;

/** A session for an error message, redacted: its label and title are free text. */
const describe = (link: SessionLink) =>
  redact(
    `${link.ref.sessionId}${link.label ? ` "${link.label}"` : ""}${link.snapshot ? ` (${link.snapshot.status.replace("_", " ")})` : ""}`,
  );

/**
 * A session whose link doesn't say which machine it ran on (an old link, or one brought in from the old board server):
 * on Cortex, which has no sessions of its own, its files are nowhere to be read, wherever the caller is.
 */
export const noMachineRecorded = (sessionId: string): AppError =>
  new AppError(
    "NOT_FOUND",
    `Session ${sessionId}'s link doesn't record which machine it ran on, so its transcript can't be read.`,
  );

/**
 * Only sessions linked to the task are read, by the id the link holds, never by a path an agent gives: the transcript
 * is found under the Claude Code folder the way session titles are.
 */
export function createSessionTranscriptReader(deps: {
  services: () => Services;
  claudeDir: string;
  /**
   * Reads a session that ran on a connected machine, there: its files aren't on this one. Null when the machine is
   * this one (a runner reading its own).
   */
  onMachine?: (ref: TranscriptRef, offset: number) => Promise<TranscriptRead> | null;
  /** False on Cortex, which has no sessions of its own: one that names no machine it ran on can't be read. */
  readsHere?: boolean;
}): SessionTranscriptReader {
  const readSession: SessionTranscriptReader["readSession"] = async (ref, offset) => {
    const remote = ref.machine ? (deps.onMachine?.(ref, offset) ?? null) : null;
    if (remote) return remote;
    if (deps.readsHere === false) {
      throw noMachineRecorded(ref.sessionId);
    }
    const path = transcriptPath(deps.claudeDir, ref.sessionId, ref.cwd);
    if (!path) {
      throw new AppError(
        "NOT_FOUND",
        `No transcript for session ${ref.sessionId} was found on this machine (it may have run elsewhere, or been cleaned up).`,
      );
    }
    // Each page reads and condenses the whole file again. No cache: a transcript is read a handful of times while an
    // agent audits it, condensing streams the file, and a live session's transcript changes between pages anyway.
    try {
      const condensed = await condenseTranscriptFile(path);
      return { stats: condensed.stats, page: pageEntries(condensed.entries, offset) };
    } catch {
      throw new AppError("NOT_FOUND", `The transcript of session ${ref.sessionId} couldn't be read.`);
    }
  };
  return {
    readSession,
    async read(taskId, { session, offset, machineId }) {
      const services = deps.services();
      const task = services.tasks.summary(taskId);
      const ranThere = (l: SessionLink) =>
        !machineId || (!!l.ref.machine && services.fleet.byInstance(l.ref.machine.id)?.id === machineId);
      const sessions = task.links.filter(
        (l): l is SessionLink => l.kind === "agent_session" && l.ref.harness === "claude-code" && ranThere(l),
      );
      if (machineId && sessions.length === 0) {
        const name = services.fleet.list().find((m) => m.id === machineId)?.name ?? "this machine";
        throw new AppError(
          "NOT_FOUND",
          `${taskLabel(task)} has no Claude Code session that ran on ${name}, and this run reads only those.`,
        );
      }
      if (sessions.length === 0) {
        const others = [
          ...(task.links.some((l) => l.kind === "t3_thread") ? ["T3 Code threads"] : []),
          ...new Set(
            task.links.flatMap((l) =>
              l.kind === "agent_session" && l.ref.harness !== "claude-code" && l.ref.harness !== "codex"
                ? [`${AGENT_HARNESSES[l.ref.harness].label} sessions`]
                : [],
            ),
          ),
        ];
        throw new AppError(
          "NOT_FOUND",
          `${taskLabel(task)} has no Claude Code transcript: no Claude Code session is linked to it` +
            `${others.length ? ` (the transcripts of ${others.join(" and ")} can't be read here)` : ""}.`,
        );
      }
      let link: SessionLink | undefined;
      let others: string[] = [];
      if (session) {
        const wanted = session.trim().toLowerCase();
        link = sessions.find((l) => l.ref.sessionId === wanted);
        if (!link) {
          throw new AppError(
            "VALIDATION",
            `Session ${redact(session)} isn't linked to ${taskLabel(task)}. Linked Claude Code sessions: ${sessions.map(describe).join("; ")}.`,
          );
        }
      } else {
        // The newest link is the session that last worked on the task. Links come oldest first, so a tie goes to
        // the later one.
        link = sessions.reduce((newest, l) => (l.createdAt >= newest.createdAt ? l : newest));
        const chosen = link;
        others = sessions.filter((l) => l !== chosen).map(describe);
      }
      if (!link) throw new AppError("INTERNAL", "No session chosen");
      const ref: AgentSessionRef = link.ref;
      const read = await readSession(ref, offset ?? 0);
      return {
        taskNumber: taskNumberValue(task),
        sessionId: ref.sessionId,
        // Free text an agent wrote, so it is redacted like the transcript.
        label: link.label ? redact(link.label) : null,
        ...(others.length ? { otherSessions: others } : {}),
        stats: read.stats,
        page: read.page,
      };
    },
  };
}
