import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

describe("/api/demo", () => {
  it("is not registered outside the sandbox", async () => {
    const h = createTestHarness({ demo: false });
    const limits = await h.request("/api/demo/provider-limits", { method: "PUT", json: { providers: null } });
    expect(limits.status).toBe(404);
    const fixes = await h.request("/api/demo/fleet/m1/fixes", { method: "PUT", json: { fixes: null } });
    expect(fixes.status).toBe(404);
  });
});
