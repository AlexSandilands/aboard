import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { readAntigravityState, toolCallOf } from "./antigravityState.ts";

// Small copies of agy's files (agy 1.5.20), built here: the real ~/.gemini is never read.

const ID = "4bd74c55-d099-440a-a447-065d0c610cba";

const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
};
const bytesField = (field: number, body: Uint8Array | string): number[] => {
  const data = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return [...varint(field * 8 + 2), ...varint(data.length), ...data];
};
const intField = (field: number, n: number): number[] => [...varint(field * 8), ...varint(n)];

/** A step payload as agy writes it: type, status, then metadata with the time it began and the tool call. */
function payload(type: number, status: number, tool: string | null, seconds = 1_796_117_170): Uint8Array {
  const created = new Uint8Array([...intField(1, seconds), ...intField(2, 858_819_162)]);
  const call = tool
    ? bytesField(4, new Uint8Array([...bytesField(1, "call_1"), ...bytesField(2, tool), ...bytesField(3, "{}")]))
    : [];
  const meta = new Uint8Array([...bytesField(1, created), ...intField(3, 2), ...call]);
  return new Uint8Array([...intField(1, type), ...intField(4, status), ...bytesField(5, meta)]);
}

type Step = [idx: number, type: number, status: number, payload: Uint8Array | null];

function agyDir(summaryStatus: string | null, steps: Step[] | null): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-state-"));
  mkdirSync(join(dir, "conversations"));
  if (summaryStatus !== null) {
    const db = new DatabaseSync(join(dir, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text NOT NULL DEFAULT '')");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(ID, summaryStatus);
    db.close();
  }
  if (steps) {
    const db = new DatabaseSync(join(dir, "conversations", `${ID}.db`));
    db.exec("CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, step_payload blob)");
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
    for (const [idx, type, status, body] of steps) insert.run(idx, type, status, body);
    db.close();
  }
  return dir;
}

const prompt: Step = [0, 14, 3, payload(14, 3, null)];
const reply: Step = [1, 15, 3, payload(15, 3, null)];

describe("readAntigravityState", () => {
  it("is busy while agy runs a turn and idle once it ends", () => {
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt]), ID)).toEqual({ status: "busy" });
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_BUSY", [prompt]), ID)).toEqual({ status: "busy" });
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_IDLE", [prompt, reply]), ID)).toEqual({ status: "idle" });
  });

  it("waits for input on a pending question, and for approval on any other waiting tool", () => {
    const ask: Step = [2, 132, 9, payload(132, 9, "ask_question")];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt, reply, ask]), ID)).toEqual({
      status: "input",
      lastActivityAt: "2026-12-01T09:26:10.000Z",
    });
    const command: Step = [2, 132, 9, payload(132, 9, "run_command")];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt, reply, command]), ID)?.status).toBe(
      "approval",
    );
  });

  it("ignores an answered question, and a waiting step the user has since typed past", () => {
    const answered: Step = [2, 132, 3, payload(132, 3, "ask_question")];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_IDLE", [prompt, reply, answered]), ID)).toEqual({
      status: "idle",
    });
    const left: Step = [2, 132, 9, payload(132, 9, "ask_question")];
    const typed: Step = [3, 14, 3, payload(14, 3, null)];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt, left, typed]), ID)).toEqual({
      status: "busy",
    });
  });

  it("ignores a waiting step left by a killed agy once the conversation is idle again", () => {
    const left: Step = [2, 132, 9, payload(132, 9, "ask_question")];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_IDLE", [prompt, reply, left]), ID)).toEqual({
      status: "idle",
    });
  });

  it("says nothing when the files aren't as expected", () => {
    // No summary database, no row, an unknown status, no conversation database or table, a payload we can't parse.
    expect(readAntigravityState(agyDir(null, [prompt]), ID)).toBeNull();
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt]), "other")).toBeNull();
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_SOMETHING_NEW", [prompt]), ID)).toBeNull();
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_IDLE", null), ID)).toBeNull();
    const bare = agyDir("CASCADE_RUN_STATUS_IDLE", null);
    writeFileSync(join(bare, "conversations", `${ID}.db`), "");
    expect(readAntigravityState(bare, ID)).toBeNull();
    const corrupt: Step = [2, 132, 9, new Uint8Array([0x2a, 0xff, 0x01, 0x00])];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt, corrupt]), ID)).toBeNull();
    const noTool: Step = [2, 132, 9, payload(132, 9, null)];
    expect(readAntigravityState(agyDir("CASCADE_RUN_STATUS_RUNNING", [prompt, noTool]), ID)).toBeNull();
  });

  it("reads a step's tool and start time", () => {
    expect(toolCallOf(payload(132, 9, "ask_question", 1_795_945_489))).toEqual({
      tool: "ask_question",
      createdAt: "2026-11-29T09:44:49.000Z",
    });
  });
});
