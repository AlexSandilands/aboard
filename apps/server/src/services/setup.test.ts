import { SETUP_PATH } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { endBackups } from "../test/backups.ts";
import { createTestHarness } from "../test/harness.ts";

// What the setup guide's button and dots go by. What a machine does to be connected is boardAccess.test.ts's.

afterEach(endBackups);
afterEach(() => vi.useRealTimers());

describe("what is set up", () => {
  it("isn't answered to someone who isn't signed in, and a runner has none", async () => {
    expect((await createTestHarness().request(SETUP_PATH, { headers: { authorization: "" } })).status).toBe(401);
    expect((await createTestHarness({ role: "runner" }).request(SETUP_PATH)).status).toBe(404);
  });
});
