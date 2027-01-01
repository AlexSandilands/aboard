import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pipedConnectCommand } from "./devices.logic";

const NOW = new Date("2026-12-15T12:00:00.000Z");

beforeEach(() => void vi.useFakeTimers({ now: NOW }));
afterEach(() => void vi.useRealTimers());

describe("what to paste", () => {
  it("never puts a machine's credential in the command itself", () => {
    expect(pipedConnectCommand("https://board.example.com")).toMatch(
      / connect https:\/\/board\.example\.com < credential\.txt$/,
    );
  });
});
