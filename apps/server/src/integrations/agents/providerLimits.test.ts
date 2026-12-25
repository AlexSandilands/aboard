import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDER_LIMITS_CACHE_MS, PROVIDER_LIMITS_REFRESH_MS, type AppSettings } from "@repo/contracts";
import { createTestHarness } from "../../test/harness.ts";
import { CodexRpcError } from "./codexAppServer.ts";
import {
  antigravityLimits,
  claudeLimits,
  codexLimits,
  codexLimitsFailure,
  createProviderLimits,
  type ProviderLimitProbes,
} from "./providerLimits.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "limits", name), "utf8");
/** Claude Code's stdout for a get_usage request, from a recorded answer. */
const claudeStdout = (name: string) =>
  `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "limits", response: JSON.parse(fixture(name)) } })}\n`;
const rows = (read: {
  windows: Array<{ group: string | null; label: string; usedPercent: number; resetsAt: string | null }>;
}) => read.windows.map((w) => [w.group, w.label, w.usedPercent, w.resetsAt]);

describe("plan limits readers", () => {
  it("reads agy usage --json by model group, 5-hour first, a bucket at the Unix epoch as not started", () => {
    const read = antigravityLimits({ code: 0, stdout: fixture("agy-usage.json"), stderr: "" });
    expect(read.status).toBe("ok");
    expect(rows(read)).toEqual([
      ["Gemini Models", "5-hour", 0.4, "2026-12-07T14:00:03.000Z"],
      ["Gemini Models", "Weekly", 1.4, "2026-12-13T10:20:53.000Z"],
      ["Claude and GPT models", "5-hour", 2, "2026-12-07T14:00:36.000Z"],
      ["Claude and GPT models", "Weekly", 1, "2026-12-14T09:00:36.000Z"],
    ]);
    const untouched = fixture("agy-usage.json").replace('"2026-12-07T14:00:03Z"', '"1970-01-01T00:00:00Z"');
    expect(antigravityLimits({ code: 0, stdout: untouched, stderr: "" }).windows[0]?.resetsAt).toBeNull();
  });

  it("tells an agy too old for usage, a signed-out one and a failure apart", () => {
    expect(antigravityLimits({ code: 2, stdout: "", stderr: 'error: unexpected argument "usage" found' }).status).toBe(
      "outdated",
    );
    expect(antigravityLimits({ code: 1, stdout: "", stderr: "Please sign in to continue" }).status).toBe("signedOut");
    expect(antigravityLimits({ code: 1, stdout: "", stderr: "boom\nnetwork down" })).toMatchObject({
      status: "error",
      message: "agy usage failed: network down",
    });
    expect(antigravityLimits({ code: 0, stdout: '{"status":"ERROR"}', stderr: "" }).status).toBe("error");
  });

  it("reads Codex's plan limits by window length, leaving model-specific ones out", () => {
    const read = codexLimits(JSON.parse(fixture("codex-rate-limits.json")));
    expect(rows(read)).toEqual([
      [null, "5-hour", 0, "2026-12-07T13:59:26.000Z"],
      [null, "Weekly", 2, "2026-12-11T23:47:27.000Z"],
    ]);
    const free = codexLimits({
      rateLimits: { limitId: "codex", planType: "free", primary: { usedPercent: 40, resetsAt: 1 } },
    });
    expect(free.windows.map((w) => [w.kind, w.label])).toEqual([["monthly", "Monthly"]]);
    expect(codexLimits({ rateLimits: null }).status).toBe("error");
  });

  it("says Codex is signed out when it asks for a login, and outdated when it has no such method", () => {
    const auth = new CodexRpcError(
      "account/rateLimits/read",
      -32600,
      "codex account authentication required to read rate limits",
    );
    expect(codexLimitsFailure(auth).status).toBe("signedOut");
    expect(codexLimitsFailure(new CodexRpcError("account/rateLimits/read", -32601, "Method not found")).status).toBe(
      "outdated",
    );
    expect(codexLimitsFailure(new Error("Codex didn't report its rate limits within 20 seconds")).status).toBe("error");
  });

  it("reads Claude Code's get_usage: the 5-hour window not started, the week, and a model's own week", () => {
    const read = claudeLimits(claudeStdout("claude-get-usage.json"));
    expect(rows(read)).toEqual([
      [null, "5-hour", 0, null],
      [null, "Weekly", 15, "2026-12-09T22:59:59.936Z"],
      [null, "Weekly Fable", 4, "2026-12-09T22:59:59.936Z"],
    ]);
  });

  it("adds Claude's extra usage with what it has cost, when it is on", () => {
    const answer = JSON.parse(fixture("claude-get-usage.json")) as { rate_limits: Record<string, unknown> };
    answer.rate_limits.spend = {
      enabled: true,
      used: { amount_minor: 1240, currency: "USD", exponent: 2 },
      limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
    };
    const stdout = JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: "limits", response: answer },
    });
    expect(claudeLimits(stdout).windows.at(-1)).toMatchObject({
      kind: "monthly",
      label: "Extra usage",
      usedPercent: 24.8,
      note: "$12.40 of $50.00",
    });
  });

  it("says Claude Code is signed out with no subscription, and outdated when it doesn't know get_usage", () => {
    expect(claudeLimits(claudeStdout("claude-get-usage-signed-out.json")).status).toBe("signedOut");
    const unknown = JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: "limits", error: "Unknown control request subtype: get_usage" },
    });
    expect(claudeLimits(unknown).status).toBe("outdated");
    expect(claudeLimits('{"type":"system"}\n').status).toBe("outdated");
  });
});

describe("plan limits service", () => {
  const settings = (providers: string[]) =>
    ({
      providers: providers.map((id) => ({ id, enabled: id !== "codex-off", cliPath: null })),
    }) as unknown as AppSettings;

  function setup(enabled: string[]) {
    let now = 1_000_000;
    const calls: string[] = [];
    let release: (() => void) | null = null;
    const probes: ProviderLimitProbes = {
      resolve: (command) => `/bin/${command}`,
      agyUsage: async () => {
        calls.push("agy");
        await new Promise<void>((r) => (release = r));
        return { code: 0, stdout: fixture("agy-usage.json"), stderr: "" };
      },
      codexRateLimits: () => {
        calls.push("codex");
        return Promise.resolve(JSON.parse(fixture("codex-rate-limits.json")));
      },
      claudeUsage: () => {
        calls.push("claude");
        return Promise.resolve(claudeStdout("claude-get-usage.json"));
      },
    };
    const service = createProviderLimits({
      services: () => ({ settings: { get: () => settings(enabled) } }) as never,
      probes,
      now: () => now,
    });
    return {
      service,
      calls,
      release: () => release?.(),
      advance: (ms: number) => (now += ms),
    };
  }

  it("reads only the enabled providers, in their order, and joins a read still running", async () => {
    const t = setup(["codex", "antigravity", "codex-off"]);
    const first = t.service.read();
    const second = t.service.read();
    await new Promise((r) => setTimeout(r, 0));
    t.release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.providers.map((p) => [p.provider, p.status])).toEqual([
      ["codex", "ok"],
      ["antigravity", "ok"],
    ]);
    expect(b).toEqual(a);
    expect(t.calls.sort()).toEqual(["agy", "codex"]);
  });

  it("keeps a read for five minutes, and lets Refresh read again at most once a minute", async () => {
    const t = setup(["claude-code"]);
    await t.service.read();
    await t.service.read();
    expect(t.calls).toEqual(["claude"]);
    const refreshed = await t.service.read({ refresh: true });
    expect(t.calls).toEqual(["claude", "claude"]);
    expect(refreshed.refreshAfter).not.toBeNull();
    t.advance(PROVIDER_LIMITS_REFRESH_MS / 2);
    await t.service.read({ refresh: true });
    expect(t.calls).toHaveLength(2);
    t.advance(PROVIDER_LIMITS_REFRESH_MS);
    expect((await t.service.read({ refresh: true })).refreshAfter).not.toBeNull();
    expect(t.calls).toHaveLength(3);
    t.advance(PROVIDER_LIMITS_CACHE_MS);
    const later = await t.service.read();
    expect(t.calls).toHaveLength(4);
    expect(later.refreshAfter).toBeNull();
  });

  it("says a CLI that isn't there, and Copilot, without starting anything", async () => {
    const t = setup(["antigravity"]);
    const service = createProviderLimits({
      services: () => ({ settings: { get: () => settings(["antigravity", "copilot-cli"]) } }) as never,
      probes: {
        resolve: () => null,
        agyUsage: () => Promise.reject(new Error("no")),
        codexRateLimits: () => Promise.reject(new Error("no")),
        claudeUsage: () => Promise.reject(new Error("no")),
      },
    });
    expect((await service.read()).providers.map((p) => [p.provider, p.status, p.message])).toEqual([
      ["copilot-cli", "unsupported", "Copilot CLI doesn't report its quota, so there is nothing to show."],
      ["antigravity", "error", "agy isn't on PATH."],
    ]);
    expect(t.calls).toEqual([]);
  });
});

// A machine's runner reads its own CLIs; Cortex has none (cortex.ts refuses providerLimits).
describe("GET /api/provider-limits", () => {
  it("answers the sandbox's stand-in once /api/demo sets one, and reads the CLIs again once it is cleared", async () => {
    const h = createTestHarness({ role: "runner", demo: true });
    const { demoProviderLimits } = await import("../../dev/providerLimitsDemo.ts");
    const demo = demoProviderLimits(Date.parse("2026-12-07T09:00:00Z"));
    expect((await h.request("/api/demo/provider-limits", { method: "PUT", json: { providers: demo } })).status).toBe(
      204,
    );
    expect(((await (await h.request("/api/provider-limits")).json()) as { providers: unknown[] }).providers).toEqual(
      demo,
    );
    await h.request("/api/demo/provider-limits", { method: "PUT", json: { providers: null } });
    expect(await (await h.request("/api/provider-limits")).json()).toMatchObject({ providers: [] });
  });

  it("answers each enabled provider from the probes the board was given", async () => {
    const h = createTestHarness({
      role: "runner",
      integrations: {
        providerLimitProbes: {
          resolve: (command) => `/bin/${command}`,
          codexRateLimits: () => Promise.resolve(JSON.parse(fixture("codex-rate-limits.json"))),
        },
      },
    });
    await h.request("/api/settings", { method: "PATCH", json: { providers: [{ id: "codex", enabled: true }] } });
    const res = await h.request("/api/provider-limits");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      providers: [{ provider: "codex", status: "ok", windows: [{ label: "5-hour" }, { label: "Weekly" }] }],
      refreshAfter: null,
    });
  });
});
