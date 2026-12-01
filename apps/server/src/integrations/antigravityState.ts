import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// What an open agy conversation is doing, read from the SQLite files agy keeps (agy 1.5.20, Linux). Only read while
// agy holds the conversation's presence lock: a killed agy leaves RUNNING and a waiting step behind.
// docs/features/agent-sessions.md has the format.

/** What agy's files say an open conversation is doing. */
export interface AntigravityState {
  status: "busy" | "idle" | "input" | "approval";
  /** When the step it waits on began (input and approval only). */
  lastActivityAt?: string;
}

/** `CORTEX_STEP_STATUS_WAITING`: a tool step waiting on the user, for an answer (`ask_question`) or for permission. */
const STEP_WAITING = 9;
/** A step that holds what the user typed. */
const STEP_USER_INPUT = 14;
const ASK_TOOL = "ask_question";
/** agy writes these while it runs; it may hold a write lock for a moment, which is waited out, not failed on. */
const BUSY_TIMEOUT_MS = 1000;

const SUMMARY_STATUS: Record<string, AntigravityState["status"]> = {
  CASCADE_RUN_STATUS_RUNNING: "busy",
  CASCADE_RUN_STATUS_BUSY: "busy",
  CASCADE_RUN_STATUS_CANCELING: "busy",
  CASCADE_RUN_STATUS_IDLE: "idle",
};

/**
 * Reads the conversation's state from `<dir>/conversation_summaries.db` and `<dir>/conversations/<id>.db`, opened
 * read-only. Null when anything isn't as expected (a missing file, table or row, a status we don't know, a payload we
 * can't parse), so the caller keeps saying only that it runs.
 */
export function readAntigravityState(dir: string, sessionId: string): AntigravityState | null {
  try {
    const summary = withDb(join(dir, "conversation_summaries.db"), (db) =>
      db.prepare("SELECT status FROM conversation_summaries WHERE conversation_id = ?").get(sessionId),
    ) as { status?: unknown } | undefined | null;
    if (!summary) return null;
    const waiting = withDb(join(dir, "conversations", `${sessionId}.db`), (db) => {
      const step = db
        .prepare("SELECT idx, step_payload FROM steps WHERE status = ? ORDER BY idx DESC LIMIT 1")
        .get(STEP_WAITING) as { idx: number; step_payload: Uint8Array | null } | undefined;
      if (!step) return { found: false } as const;
      // A prompt after the waiting step means the user moved on and the step was left behind.
      const typed = db.prepare("SELECT MAX(idx) AS idx FROM steps WHERE step_type = ?").get(STEP_USER_INPUT) as
        | { idx: number | null }
        | undefined;
      if (typed?.idx != null && typed.idx > step.idx) return { found: false } as const;
      return { found: true, call: step.step_payload ? toolCallOf(step.step_payload) : null } as const;
    });
    if (waiting === null) return null;
    const status = typeof summary.status === "string" ? SUMMARY_STATUS[summary.status] : undefined;
    // agy waits on the user inside a turn, so the summary says busy then (agy 1.5.20). A waiting step under an idle
    // summary was left behind, by a killed agy whose conversation has since been opened again.
    if (waiting.found && status === "busy") {
      if (!waiting.call) return null;
      return {
        status: waiting.call.tool === ASK_TOOL ? "input" : "approval",
        ...(waiting.call.createdAt ? { lastActivityAt: waiting.call.createdAt } : {}),
      };
    }
    return status ? { status } : null;
  } catch {
    return null;
  }
}

/** Runs `read` on the database at `path` opened read-only; null when there is no such file. */
function withDb<T>(path: string, read: (db: DatabaseSync) => T): T | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/**
 * The tool and start time of a step's payload, a protobuf message: field 5 is the step's metadata, in which field 1 is
 * when it was made (a Timestamp: 1 seconds, 2 nanos) and field 4 the tool call (2 its name). Null when it isn't there.
 */
export function toolCallOf(payload: Uint8Array): { tool: string; createdAt: string | null } | null {
  const meta = lastField(payload, 5);
  if (!meta || typeof meta === "number") return null;
  const call = lastField(meta, 4);
  if (!call || typeof call === "number") return null;
  const name = lastField(call, 2);
  if (!name || typeof name === "number") return null;
  const tool = new TextDecoder("utf-8", { fatal: true }).decode(name);
  if (!tool) return null;
  const created = lastField(meta, 1);
  const seconds = created && typeof created !== "number" ? lastField(created, 1) : null;
  const createdAt = typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
  return { tool, createdAt };
}

/**
 * The last value of field `field` in a protobuf message: a number for a varint, the bytes for a length-delimited
 * field. Throws on a message that isn't well formed.
 */
function lastField(buf: Uint8Array, field: number): number | Uint8Array | null {
  let found: number | Uint8Array | null = null;
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      if (at >= buf.length || shift > 63) throw new Error("bad varint");
      const byte = buf[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return value;
    }
  };
  while (at < buf.length) {
    const key = varint();
    const [number, wire] = [Math.floor(key / 8), key % 8];
    let value: number | Uint8Array | null = null;
    if (wire === 0) value = varint();
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const length = varint();
      if (at + length > buf.length) throw new Error("bad length");
      value = buf.subarray(at, at + length);
      at += length;
    } else throw new Error(`unsupported wire type ${wire}`);
    if (at > buf.length) throw new Error("truncated");
    if (number === field && value !== null) found = value;
  }
  return found;
}
