import type { CommandRun } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { askFacts } from "./commandAskDialog.logic";

const NOW = new Date("2026-12-15T12:00:00.000Z");

const ask = (over: Partial<CommandRun> = {}): CommandRun => ({
  id: "abcd2345",
  command: "boards archive",
  args: { board: "personal" },
  board: null,
  by: { agent: true, name: "claude-code on engine" },
  state: "waiting",
  question: {
    title: "Archive the board “Personal”?",
    body: "It becomes read-only.",
    facts: [{ label: "Board", value: "Personal" }],
    yes: "Archive board",
  },
  createdAt: "2026-12-15T11:55:00.000Z",
  expiresAt: "2026-12-15T12:12:00.000Z",
  answeredAt: null,
  answeredBy: null,
  endedAt: null,
  error: null,
  ...over,
});

describe("the window", () => {
  it("lists what the command is about, who asks, what they typed and how long it waits", () => {
    expect(askFacts(ask(), NOW)).toEqual([
      { label: "Board", value: "Personal" },
      { label: "Asked by", value: "claude-code on engine, an agent" },
      { label: "Command", value: "aboard boards archive personal", code: true },
      { label: "Runs out", value: "in 12 minutes" },
    ]);
  });

  it("still shows a command this version doesn't know", () => {
    expect(askFacts(ask({ command: "boards fly", question: null }), NOW)[1]?.value).toBe("aboard boards fly");
  });
});
