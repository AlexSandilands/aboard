import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCodexTurnReader, DEEP_SEARCH_MS } from "./codexState.ts";

const THREAD = "019b2c3d-4e5f-7a6b-8c9d-0e1f2a3b4c5d";

let home: string;
let log: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "codex-state-"));
  const folder = join(home, "sessions", "2026", "03", "04");
  mkdirSync(folder, { recursive: true });
  log = join(folder, `rollout-2026-03-04T10-00-00-${THREAD}.jsonl`);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// The shapes codex-cli 0.180.0 writes, with the fields that don't matter here left out.
const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: "2026-03-04T10:00:00.000Z", type, payload })}\n`;

describe("the family of a Codex thread", () => {
  const own = { id: THREAD, session_id: THREAD, source: "cli", thread_source: "user" };
  const alone = { root: THREAD, parents: [], orphan: false };
  const family = () => createCodexTurnReader(home).family(THREAD);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "isn't no log while a folder can't be read",
    async () => {
      const month = join(home, "sessions", "2026", "03");
      chmodSync(month, 0);
      try {
        expect(await family()).toBeNull();
      } finally {
        chmodSync(month, 0o700);
      }
      expect(await family()).toBe("no log");
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is forgotten while its log can't be read",
    async () => {
      let now = Date.now();
      const reader = createCodexTurnReader(home, () => now);
      writeFileSync(log, line("session_meta", own));
      expect(await reader.family(THREAD)).toEqual(alone);
      chmodSync(log, 0);
      expect(await reader.family(THREAD)).toBeNull();
      chmodSync(log, 0o600);
      now += DEEP_SEARCH_MS;
      expect(await reader.family(THREAD)).toEqual(alone);
    },
  );
});
