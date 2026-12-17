import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "./test/harness.ts";

describe("app", () => {
  it("serves health and migrates the database", async () => {
    const h = createTestHarness();
    const res = await h.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: BRAND.id, version: BRAND.version, role: "cortex" });
    const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining(["projects", "tasks", "plan_steps", "task_links"]),
    );
  });

  // The localhost guard is a runner's; a Cortex has its own (publicGuard.test.ts).
  it("rejects foreign hosts and origins", async () => {
    const h = createTestHarness({ role: "runner" });
    expect((await h.request("/api/health", { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await h.request("/api/health", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    const withOrigin = async (origin: string) => (await h.request("/api/health", { headers: { origin } })).status;
    expect(await withOrigin("http://localhost:5317")).toBe(200);
    expect(await withOrigin("http://127.0.0.1:4317")).toBe(200);
    expect(await withOrigin("http://[::1]:4317")).toBe(200);
    // Other local servers (any port but ours or the Vite dev port) are cross-origin too.
    expect(await withOrigin("http://localhost:3000")).toBe(403);
    expect(await withOrigin("http://127.0.0.1")).toBe(403);
    expect(await withOrigin("null")).toBe(403);
  });

  it("allows the configured Vite port instead of the default one", async () => {
    const h = createTestHarness({ role: "runner", webPort: 5391 });
    const withOrigin = async (origin: string) => (await h.request("/api/health", { headers: { origin } })).status;
    expect(await withOrigin("http://127.0.0.1:5391")).toBe(200);
    expect(await withOrigin("http://127.0.0.1:4317")).toBe(200);
    expect(await withOrigin("http://127.0.0.1:5317")).toBe(403);
    expect(await withOrigin("http://127.0.0.1:5392")).toBe(403);
  });
});
