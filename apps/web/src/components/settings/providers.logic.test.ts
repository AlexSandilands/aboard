import { harnessAvailable } from "~/components/sessions/sessions.logic";
import {
  EMPTY_MODEL_TIERS,
  type ProviderSetting,
  type ProviderStatus,
  type ProvidersStatus,
  type T3IntegrationStatus,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  activeHarnesses,
  addableProviders,
  mcpProviderItems,
  mcpProviderState,
  serversMissing,
  agentClisOf,
  askStatus,
  offeredHandoffTargets,
  cliDot,
  detectionLabel,
  patchProvider,
  providerDot,
  providerNotes,
  providerSubtitle,
  selectedProvider,
  shownProviders,
  t3Dot,
  versionOf,
  withoutProvider,
  withT3Status,
  withProvider,
} from "./providers.logic";

const t3 = (patch: Partial<NonNullable<ProviderStatus["t3"]>> = {}): ProviderStatus => ({
  id: "t3-code",
  cli: null,
  mcp: null,
  models: null,
  t3: {
    detected: true,
    origin: "http://127.0.0.1:3773",
    label: null,
    liveStatus: "ok",
    error: null,
    tokenSet: true,
    ...patch,
  },
});

const agent = (
  patch: { cli?: Partial<NonNullable<ProviderStatus["cli"]>>; mcp?: Partial<NonNullable<ProviderStatus["mcp"]>> } = {},
): ProviderStatus => ({
  id: "claude-code",
  cli: { found: true, path: "/bin/claude", version: "2.1.30 (Claude Code)", error: null, ...patch.cli },
  mcp: { registered: true, connected: true, scope: "user", name: "aboard", detail: "Connected", ...patch.mcp },
  t3: null,
  models: null,
});

const on = (id: ProviderSetting["id"], enabled = true): ProviderSetting => ({ id, enabled, cliPath: null });

describe("provider dots", () => {
  it("T3 Code is green only once a saved token connects", () => {
    expect(t3Dot(undefined).tone).toBe("muted");
    expect(t3Dot(t3({ detected: false }).t3).tone).toBe("muted");
    expect(t3Dot(t3({ tokenSet: false }).t3).tone).toBe("muted");
    expect(t3Dot(t3({ liveStatus: "error", error: "Bad token" }).t3)).toEqual({ tone: "warning", label: "Bad token" });
    expect(t3Dot(t3().t3).tone).toBe("success");
  });

  it("a CLI provider is green only when its CLI runs and the board's MCP is registered", () => {
    expect(cliDot("Claude Code", undefined)).toEqual({ tone: "muted", label: "Checking" });
    expect(cliDot("Claude Code", undefined, true)).toEqual({ tone: "warning", label: "Couldn't check Claude Code" });
    expect(cliDot("Claude Code", agent())).toEqual({ tone: "success", label: "Ready" });
    expect(cliDot("Claude Code", agent({ cli: { found: false, error: "claude isn't on PATH" } }))).toEqual({
      tone: "warning",
      label: "Claude Code CLI not working: claude isn't on PATH",
    });
    expect(cliDot("Claude Code", agent({ mcp: { registered: false, connected: null } }))).toEqual({
      tone: "warning",
      label: "MCP server not registered",
    });
  });

  it("an MCP server the harness can't confirm, or reports as down, doesn't turn a ready CLI amber", () => {
    expect(cliDot("Copilot", agent({ mcp: { connected: null } })).tone).toBe("success");
    // A project-only registration is amber: it is missing in every other folder.
    expect(cliDot("Claude Code", agent({ mcp: { scope: "local", connected: null } })).tone).toBe("warning");
    const down = cliDot("Copilot", agent({ mcp: { connected: false } }));
    expect(down.tone).toBe("success");
    expect(down.label).toContain("not connected");
  });

  it("a provider switched off is grey whatever detection says", () => {
    expect(providerDot("claude-code", agent(), { enabled: false })).toEqual({ tone: "muted", label: "Off" });
    expect(providerDot("claude-code", agent(), { enabled: true }).tone).toBe("success");
    expect(providerDot("t3-code", t3(), { enabled: true }).tone).toBe("success");
    expect(providerDot("t3-code", undefined, undefined, true).tone).toBe("warning");
  });
});

describe("the provider list", () => {
  it("shows the CLI's version, or T3 Code's name, under each provider", () => {
    expect(providerSubtitle("claude-code", agent())).toBe("v2.1.30");
    expect(providerSubtitle("claude-code", agent({ cli: { found: false } }))).toBe("CLI not found");
    expect(providerSubtitle("t3-code", t3({ label: "Laptop" }))).toBe("Laptop");
    expect(providerSubtitle("t3-code", t3({ detected: false }))).toBe("Not running");
    expect(providerSubtitle("codex", undefined)).toBeNull();
    expect(versionOf("copilot 1.0.3-beta.2")).toBe("v1.0.3-beta.2");
    expect(versionOf("unknown")).toBe("unknown");
  });

  it("selects the provider in the URL, else the first added, else none", () => {
    const added = [on("claude-code"), on("codex")];
    expect(selectedProvider(added, "codex")).toBe("codex");
    // One not added yet still shows, so a search result can offer to add it.
    expect(selectedProvider(added, "t3-code")).toBe("t3-code");
    expect(selectedProvider(added, "gemini")).toBe("claude-code");
    expect(selectedProvider(added, null)).toBe("claude-code");
    expect(selectedProvider([], null)).toBeNull();
  });

  it("adds at the end, switches, and removes without touching the others", () => {
    const list = [on("codex")];
    expect(withProvider(list, "t3-code")).toEqual([on("codex"), on("t3-code")]);
    expect(withProvider(list, "codex")).toEqual(list);
    expect(patchProvider(list, "codex", { enabled: false, cliPath: "/opt/codex" })).toEqual([
      { id: "codex", enabled: false, cliPath: "/opt/codex" },
    ]);
    expect(withoutProvider([on("codex"), on("t3-code")], "codex")).toEqual([on("t3-code")]);
  });

  it("offers the offered harnesses that are added and on to the model pickers", () => {
    expect(activeHarnesses({ providers: [on("t3-code"), on("antigravity"), on("codex", false)] })).toEqual([
      "antigravity",
    ]);
    // The Copilot CLI isn't offered (ADR 0022): a stored entry never reaches a picker.
    expect(activeHarnesses({ providers: [on("copilot-cli")] })).toEqual([]);
    expect(activeHarnesses(undefined)).toEqual([]);
  });
});

describe("the Add provider dialog", () => {
  it("offers only the offered providers not added yet, in the registry's order", () => {
    expect(addableProviders([])).toEqual(["t3-code", "claude-code", "codex", "antigravity"]);
    expect(addableProviders([on("codex"), on("t3-code", false)])).toEqual(["claude-code", "antigravity"]);
  });

  it("never lists or selects a stored provider the board doesn't offer", () => {
    const stored = [on("copilot-cli", false), on("codex")];
    expect(shownProviders(stored)).toEqual([on("codex")]);
    expect(selectedProvider(stored, null)).toBe("codex");
    expect(selectedProvider(stored, "copilot-cli")).toBe("codex");
    expect(selectedProvider([on("copilot-cli", false)], "copilot-cli")).toBeNull();
  });

  it("says whether each is installed here", () => {
    expect(detectionLabel("claude-code", agent())).toEqual({ tone: "success", label: "Installed · v2.1.30" });
    expect(detectionLabel("claude-code", agent({ cli: { found: false } }))).toEqual({
      tone: "muted",
      label: "Not found",
    });
    expect(detectionLabel("t3-code", t3()).label).toBe("Running");
    expect(detectionLabel("codex", undefined).label).toBe("Checking…");
  });
});

describe("a provider's notes", () => {
  it("tells the user where Codex keeps a lockdown only in part, and nothing for a provider that keeps them all", () => {
    expect(providerNotes("codex")).toEqual([
      expect.stringMatching(/^Codex can't confine its file reads/),
      expect.stringMatching(/^Codex can't be started with no tools/),
      expect.stringMatching(/^Codex holds a read-only run/),
    ]);
    expect(providerNotes("claude-code")).toEqual([]);
    expect(providerNotes("t3-code")).toEqual([]);
  });
});

describe("a custom hand-off's targets", () => {
  it("leaves out a provider the board doesn't offer, unless it is the one saved", () => {
    expect(offeredHandoffTargets("codex")).toEqual(["t3-code", "claude-code", "codex", "antigravity"]);
    expect(offeredHandoffTargets("copilot-cli")).toEqual([
      "t3-code",
      "claude-code",
      "codex",
      "copilot-cli",
      "antigravity",
    ]);
  });

  it("offers only T3 Code in the cloud, beside a saved target from elsewhere", () => {
    expect(offeredHandoffTargets("t3-code", true)).toEqual(["t3-code"]);
    expect(offeredHandoffTargets("codex", true)).toEqual(["t3-code", "codex"]);
  });
});

describe("agentClisOf", () => {
  it("maps the providers' CLI checks to the harnesses, whether or not they are added", () => {
    const status: ProvidersStatus = {
      mcpUrl: "http://127.0.0.1:4317/mcp",
      checkedAt: "",
      providers: [t3(), agent(), { id: "codex", cli: null, mcp: null, t3: null, models: null }],
    };
    expect(agentClisOf(status)).toEqual([
      { harness: "claude-code", available: true, path: "/bin/claude" },
      { harness: "codex", available: false, path: null },
      { harness: "copilot-cli", available: false, path: null },
      { harness: "antigravity", available: false, path: null },
    ]);
    expect(agentClisOf(undefined)).toBeUndefined();
  });

  it("has none on a cloud board, so no session link offers to open a terminal", () => {
    expect(harnessAvailable(agentClisOf(undefined, true), "claude-code")).toBe(false);
  });
});

describe("askStatus", () => {
  const settings = (providers: ProviderSetting[]) => ({
    providers,
    modelTiers: EMPTY_MODEL_TIERS,
    modelProfiles: [],
    operationModels: {},
  });
  const codexStatus = (found = true): ProviderStatus => ({ ...agent({ cli: { found } }), id: "codex" });
  const PROVIDERS_LIST = { entryId: "agents.providers", label: "Open Providers" };

  it("isn't known until the settings load", () => {
    expect(askStatus(undefined, undefined)).toEqual({
      unavailable: null,
      provider: null,
      runsOn: null,
      warning: null,
      setUp: PROVIDERS_LIST,
    });
  });

  it("can't run in the cloud, whatever is added, and offers nothing to set up", () => {
    const status = askStatus(settings([on("claude-code")]), [agent()], true);
    expect(status.unavailable).toContain("needs a coding agent");
    expect(status.setUp).toBeNull();
  });

  it("names Claude Code when it is the only provider, with no note", () => {
    const status = askStatus(settings([on("claude-code")]), [agent()]);
    expect(status).toMatchObject({ unavailable: null, provider: "Claude Code", warning: null, setUp: PROVIDERS_LIST });
    expect(status.runsOn).toMatch(/^Claude Code/);
    // The CLI check hasn't come back yet: shown as available.
    expect(askStatus(settings([on("claude-code")]), undefined).unavailable).toBeNull();
  });

  it("runs on Codex alone, with its lockdown note", () => {
    const status = askStatus(settings([on("codex")]), [codexStatus()]);
    expect(status).toMatchObject({ unavailable: null, provider: "Codex", setUp: PROVIDERS_LIST });
    expect(status.runsOn).toMatch(/^Codex/);
    expect(status.warning).toBeTruthy();
  });

  it("names the model and effort the Ask operation is set to", () => {
    const status = askStatus(
      {
        ...settings([on("codex")]),
        operationModels: { ask: { provider: "codex", model: "gpt-5.5-mini", effort: "low" } },
      },
      [codexStatus()],
    );
    expect(status.runsOn).toBe("Codex · gpt-5.5-mini (low)");
  });

  it("runs on Antigravity over ACP", () => {
    expect(askStatus(settings([on("antigravity")]), [])).toMatchObject({ unavailable: null, provider: "Antigravity" });
  });

  it("points the button at the CLI path when the provider's CLI isn't found", () => {
    expect(
      askStatus(settings([{ id: "claude-code", enabled: true, cliPath: "/opt/claude" }]), [
        agent({ cli: { found: false } }),
      ]),
    ).toMatchObject({
      unavailable: "The Claude Code CLI wasn't found at /opt/claude.",
      setUp: { entryId: "agents.providers.claude-code.cli-path", label: "Set the Claude Code CLI path" },
    });
    expect(askStatus(settings([on("codex")]), [codexStatus(false)])).toMatchObject({
      unavailable: "The Codex CLI (codex) wasn't found on your PATH.",
      setUp: { entryId: "agents.providers.codex.cli-path", label: "Set the Codex CLI path" },
    });
  });

  it("refuses, and points at Providers, when nothing added can run it", () => {
    for (const providers of [[], [on("claude-code", false)]]) {
      const status = askStatus(settings(providers), [agent()]);
      expect(status.unavailable).toContain("Ask needs a provider");
      expect(status).toMatchObject({ provider: null, runsOn: null, setUp: PROVIDERS_LIST });
    }
  });
});

describe("withT3Status", () => {
  const cached = (t3Patch: Partial<NonNullable<ProviderStatus["t3"]>> = {}): ProvidersStatus => ({
    mcpUrl: "http://127.0.0.1:4317/mcp",
    checkedAt: "2026-11-09T00:00:00.000Z",
    providers: [t3({ detected: false, origin: null, liveStatus: "off", ...t3Patch }), agent()],
  });
  const live = (patch: Partial<T3IntegrationStatus> = {}): T3IntegrationStatus => ({
    detected: true,
    origin: "http://127.0.0.1:3773",
    environmentId: "env-1",
    label: "MY-PC",
    liveStatus: "ok",
    error: null,
    ...patch,
  });

  it("flips T3 Code to detected when the event says it appeared", () => {
    const next = withT3Status(cached(), live());
    expect(next?.providers[0]?.t3).toMatchObject({ detected: true, origin: "http://127.0.0.1:3773", liveStatus: "ok" });
  });

  it("keeps the saved-token flag from the cache, which the event doesn't carry", () => {
    expect(withT3Status(cached({ tokenSet: true }), live())?.providers[0]?.t3?.tokenSet).toBe(true);
    expect(withT3Status(cached({ tokenSet: false }), live())?.providers[0]?.t3?.tokenSet).toBe(false);
  });

  it("leaves the other providers and the rest of the status as they were", () => {
    const before = cached();
    const next = withT3Status(before, live());
    expect(next?.providers[1]).toBe(before.providers[1]);
    expect(next?.mcpUrl).toBe(before.mcpUrl);
    expect(next?.checkedAt).toBe(before.checkedAt);
  });
});

describe("the provider for the user's own MCP servers", () => {
  const switchedOn = (...ids: ProviderSetting["id"][]) => ids.map((id) => ({ id, enabled: true }));

  it("offers each provider switched on, never one the board doesn't offer", () => {
    const providers = [...switchedOn("claude-code", "copilot-cli"), { id: "codex" as const, enabled: false }];
    expect(mcpProviderItems({ providers }).map((item) => item.value)).toEqual(["claude-code"]);
  });

  it("says what runs them now, and warns when nothing does", () => {
    expect(mcpProviderState({ providers: switchedOn("codex"), mcpProvider: null })).toMatchObject({
      provider: "codex",
      detail: "Codex, the only provider switched on.",
      tone: "success",
    });
    expect(mcpProviderState({ providers: switchedOn("codex", "claude-code"), mcpProvider: null })).toMatchObject({
      provider: null,
      tone: "warning",
      detail: expect.stringContaining("refuse until you choose one"),
    });
    expect(
      mcpProviderState({ providers: switchedOn("codex", "claude-code"), mcpProvider: "claude-code" }),
    ).toMatchObject({ provider: "claude-code", tone: "success" });
    expect(mcpProviderState({ providers: switchedOn("codex"), mcpProvider: "antigravity" })).toMatchObject({
      tone: "warning",
      detail: "Antigravity isn't switched on, so they refuse.",
    });
  });

  it("names the servers a provider doesn't list, and none when its list is unknown", () => {
    const rules = ["mcp__jira__get_issue", "mcp__jira", "mcp__linear__x", "WebFetch"];
    expect(serversMissing(rules, ["jira"])).toEqual(["linear"]);
    expect(serversMissing(rules, null)).toEqual([]);
  });
});
