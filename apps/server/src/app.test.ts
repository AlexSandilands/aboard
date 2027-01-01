import { describe, expect, it } from "vitest";
import { createTestHarness } from "./test/harness.ts";

describe("app", () => {
  // The localhost guard is a runner's; a Cortex has its own (publicGuard.test.ts).
  it("rejects foreign hosts and origins", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await h.request("/api/health", { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await h.request("/api/health", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    const withOrigin = async (origin: string) => (await h.request("/api/health", { headers: { origin } })).status;
    expect(await withOrigin("http://127.0.0.1:4317")).toBe(200);
    expect(await withOrigin("http://[::1]:4317")).toBe(200);
    // Other local servers are cross-origin too, the web app's dev port with them: a runner serves no web app.
    expect(await withOrigin("http://localhost:5317")).toBe(403);
    expect(await withOrigin("http://localhost:3000")).toBe(403);
    expect(await withOrigin("http://127.0.0.1")).toBe(403);
    expect(await withOrigin("null")).toBe(403);
  });
});
