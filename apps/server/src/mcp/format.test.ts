import { describe, expect, it } from "vitest";
import type { SessionTranscript } from "../integrations/agents/sessionTranscript.ts";
import { renderTranscript } from "./format.ts";

describe("renderTranscript", () => {
  const transcript = (page: Partial<SessionTranscript["page"]>, label: string | null = null): SessionTranscript => ({
    taskNumber: 7,
    sessionId: "s-1",
    label,
    stats: {
      turns: 1,
      toolCalls: 2,
      errors: 0,
      denials: 1,
      retries: 0,
      interruptions: 0,
      startedAt: "2026-01-01T10:00:00.000Z",
      endedAt: "2026-01-01T10:12:00.000Z",
      durationMs: 12 * 60_000,
    },
    page: { lines: [], offset: 0, total: 0, next: null, ...page },
  });

  it("redacts the session's label", () => {
    const value = "x7".repeat(8);
    const out = renderTranscript(transcript({}, `run ${["TOK", "EN"].join("")}=${value}`));
    expect(out.includes(value)).toBe(false);
    expect(out.includes("[redacted]")).toBe(true);
  });
});
