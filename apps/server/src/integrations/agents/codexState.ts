import { open, stat } from "node:fs/promises";
import { codexUsageFile } from "../usage/codexUsage.ts";
import { objectAt, parseLine } from "../usage/usageFiles.ts";

// Whether an open Codex thread is in a turn, read from the end of its session log (`rollout-*.jsonl`, codex-cli
// 0.180.0, Linux). Only asked while a Codex process holds the thread's writer lock: a killed one leaves a turn open. The
// process that opens the thread again holds the lock too, so a turn from before it started isn't taken for a running one.
// docs/features/agent-sessions.md has the format.

/** At most this much of the end of a log is read at a time. */
export const TAIL_BYTES = 512 * 1024;
/** How long a thread whose log isn't in today's or yesterday's folder waits before the whole tree is searched again. */
export const DEEP_SEARCH_MS = 10 * 60_000;

/** The events that begin and end a turn. codex-cli 0.180.0 writes the `task_` names and takes the `turn_` ones too. */
const BEGINS: ReadonlySet<unknown> = new Set(["task_started", "turn_started"]);
const ENDS: ReadonlySet<unknown> = new Set(["task_complete", "turn_complete", "turn_aborted"]);

type Turn =
  /** A turn runs, begun at `at` (NaN when the log doesn't say); `id` is null in a log that doesn't name it. */
  | { state: "busy"; id: string | null; at: number }
  | { state: "idle" }
  /** No word: the last event is further back than was read, or came before a damaged line. */
  | { state: "unknown" };

interface Read {
  path: string;
  /** The end of the last whole line read. */
  offset: number;
  size: number;
  mtimeMs: number;
  turn: Turn;
  /** The file ended in the middle of a line, which may be the start of a turn. */
  partial: boolean;
}

/** How a line that is no event begins. */
const OTHER_LINE = /^\{"timestamp":"[^"]*","type":"(?!event_msg")\w+",/;

/**
 * The turn as it is after one line of the log. A line that isn't an event of a turn changes nothing. One that can't be
 * read (cut off by a kill, and written on after) may have begun a turn, so no thread is idle by what came before it.
 */
function afterLine(turn: Turn, line: string): Turn {
  // Cheap to rule out: most lines are messages and tool output, some of them megabytes long.
  if (line.trim() === "" || (OTHER_LINE.test(line) && !line.includes('"event_msg"'))) return turn;
  const entry = parseLine(line);
  if (entry && typeof entry.type === "string" && entry.type !== "event_msg") return turn;
  const payload = objectAt(entry?.payload);
  if (!entry || typeof payload?.type !== "string") return turn.state === "idle" ? { state: "unknown" } : turn;
  const id = typeof payload.turn_id === "string" ? payload.turn_id : null;
  if (BEGINS.has(payload.type)) return { state: "busy", id, at: Date.parse(String(entry.timestamp)) };
  if (!ENDS.has(payload.type)) return turn;
  // The end of another turn than the one that runs says nothing of it.
  if (turn.state === "busy" && turn.id && id && turn.id !== id) return turn;
  return { state: "idle" };
}

/** How far the clock may have been set since the boot, which a process's start is worked out from. */
export const CLOCK_SLACK_MS = 60_000;

export interface CodexTurnReader {
  /**
   * "busy" while a turn runs, "idle" once it ended or was stopped, null when the log doesn't say. `openedAt`: when the
   * process that has the thread open started, if known; a turn from before then was cut off, which says nothing of now.
   */
  read(threadId: string, openedAt?: number | null): Promise<"busy" | "idle" | null>;
}

/** Remembers what it read of each log, so an unchanged one isn't opened again and a longer one is read from there. */
export function createCodexTurnReader(codexHome: string, now: () => number = Date.now): CodexTurnReader {
  const reads = new Map<string, Read>();
  const searched = new Map<string, number>();

  const fileOf = async (threadId: string): Promise<string | null> => {
    const at = searched.get(threadId);
    const deep = at === undefined || now() - at >= DEEP_SEARCH_MS;
    if (deep) searched.set(threadId, now());
    return (await codexUsageFile(codexHome, threadId, { deep, now: new Date(now()) }))?.path ?? null;
  };

  const readOn = async (path: string, before: Read | undefined): Promise<Read> => {
    const file = await open(path, "r");
    try {
      const { size, mtimeMs } = await file.stat();
      const known = before && before.path === path && size >= before.offset ? before : null;
      const from = Math.max(known?.offset ?? 0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(size - from);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, from + length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, length);
      // Begun in the middle of the file, past what was read before: the first line is only the end of one, and what
      // was known before says nothing of what was passed over.
      const skipped = from > (known?.offset ?? 0);
      const start = skipped ? bytes.indexOf(0x0a) + 1 : 0;
      const end = bytes.lastIndexOf(0x0a) + 1;
      let turn: Turn = skipped || !known ? { state: "unknown" } : known.turn;
      if (!skipped || start > 0) {
        for (const line of bytes.subarray(start, end).toString("utf8").split("\n")) turn = afterLine(turn, line);
      }
      return { path, offset: from + end, size, mtimeMs, turn, partial: end < length };
    } finally {
      await file.close();
    }
  };

  return {
    async read(threadId, openedAt = null) {
      try {
        const before = reads.get(threadId);
        // Archiving moves the log, and then it is looked for again.
        const there = before ? await stat(before.path).catch(() => null) : null;
        let read = before;
        if (!before || !there || there.size !== before.size || there.mtimeMs !== before.mtimeMs) {
          const path = there ? before!.path : await fileOf(threadId);
          if (!path) {
            reads.delete(threadId);
            return null;
          }
          read = await readOn(path, before);
          reads.set(threadId, read);
        }
        const { turn, partial } = read!;
        if (turn.state === "unknown") return null;
        if (turn.state === "busy" && openedAt !== null && turn.at < openedAt - CLOCK_SLACK_MS) return null;
        return turn.state === "idle" && partial ? null : turn.state;
      } catch {
        reads.delete(threadId);
        return null;
      }
    },
  };
}
