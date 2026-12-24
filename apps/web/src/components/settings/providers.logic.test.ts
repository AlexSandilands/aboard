import {
  type AgentHarness,
  EMPTY_MODEL_TIERS,
  type MachineProviders,
  type ProviderSetting,
  type ProviderStatus,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  activeHarnesses,
  askMachine,
  askMachines,
  askStatus,
  addableProviders,
  mcpProviderItems,
  mcpProviderSelect,
  offeredHandoffTargets,
  cliDot,
  detectionLabel,
  patchProvider,
  providerDot,
  providerNotes,
  providerRow,
  providerSubtitle,
  selectedProvider,
  hasProviderOn,
  shownProviders,
  t3Dot,
  versionOf,
  withoutProvider,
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
      // Only named: the card's Not working line says why.
      label: "Claude Code CLI not working",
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

  it("tells whether a provider is on, not only added", () => {
    expect(hasProviderOn([on("codex", false), on("t3-code")])).toBe(true);
    expect(hasProviderOn([on("codex", false), on("t3-code", false)])).toBe(false);
    expect(hasProviderOn([on("copilot-cli")])).toBe(false);
    expect(hasProviderOn([])).toBe(false);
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

describe("a provider's row", () => {
  it("says in a few words that a provider in use isn't held to everything, with the notes behind its info", () => {
    const row = providerRow("codex", true);
    expect(row.status).toBe("Not held to every limit.");
    expect(row.status?.length ?? 0).toBeLessThan(40);
    for (const note of providerNotes("codex")) expect(row.info).toContain(note);
  });

  it("says nothing on the surface for one that is off or keeps every limit", () => {
    expect(providerRow("codex", false).status).toBeNull();
    expect(providerRow("claude-code", true).status).toBeNull();
    // What it is for is behind the info, not a line under its name.
    expect(providerRow("claude-code", true).info).toContain("headless Sail runs");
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
});

describe("the provider for the user's own MCP servers", () => {
  const switchedOn = (...ids: ProviderSetting["id"][]) => ids.map((id) => ({ id, enabled: true }));

  it("offers each provider switched on, never one the board doesn't offer", () => {
    const providers = [...switchedOn("claude-code", "copilot-cli"), { id: "codex" as const, enabled: false }];
    expect(mcpProviderItems({ providers }).map((item) => item.value)).toEqual(["claude-code"]);
  });

  const jira = (lists: Partial<Record<AgentHarness, string[] | null>>) => ({ servers: ["jira"], lists });

  it("starts with Automatic, and keeps a picked provider that was switched off", () => {
    const { items } = mcpProviderSelect({ providers: switchedOn("codex") }, "claude-code", jira({}));
    expect(items.map((item) => item.label)).toEqual(["Automatic", "Codex", "Claude Code (off)"]);
  });

  it("warns when the picked provider lacks a server, or on Automatic when every provider does", () => {
    const providers = switchedOn("claude-code", "codex");
    const warning = (picked: AgentHarness | null, lists: Parameters<typeof jira>[0]) =>
      mcpProviderSelect({ providers }, picked, jira(lists)).warning;
    expect(warning(null, { codex: ["jira"], "claude-code": [] })).toBeNull();
    expect(warning(null, { codex: [], "claude-code": [] })).toBe(
      'No provider has "jira" (looked in Claude Code, Codex): set it up in one of them.',
    );
    expect(warning("codex", { codex: [], "claude-code": ["jira"] })).toBe(
      '"jira" isn\'t installed in Codex: set it up there, or choose Automatic.',
    );
    // A list that couldn't be read warns of nothing, and nor do tools that name no server.
    expect(warning(null, { codex: null, "claude-code": [] })).toBeNull();
    expect(warning("codex", {})).toBeNull();
    expect(mcpProviderSelect({ providers }, "codex", { servers: [], lists: { codex: [] } }).warning).toBeNull();
  });
});

describe("askStatus", () => {
  const settings = (providers: ProviderSetting[]) => ({
    providers,
    modelTiers: EMPTY_MODEL_TIERS,
    modelProfiles: [],
    operationModels: {},
  });
  const PROVIDERS_LIST = { entryId: "agents.providers", label: "Open Providers" };
  const machine = (name: string, found: boolean | null, over: Partial<MachineProviders> = {}): MachineProviders => ({
    machine: { id: name, instanceId: `inst-${name}`, name },
    state: "live",
    error: null,
    lastSeenAt: null,
    cliPaths: {},
    report:
      found === null
        ? {}
        : {
            providers: {
              ok: true,
              value: { mcpUrl: "", checkedAt: "", providers: [agent({ cli: { found } })] },
              readAt: "2026-12-17T08:00:00.000Z",
            },
          },
    ...over,
  });

  it("isn't known until the settings load", () => {
    expect(askStatus(undefined, undefined)).toMatchObject({ unavailable: null, provider: null, setUp: PROVIDERS_LIST });
  });

  it("names the provider, its model and the machine that answers", () => {
    const status = askStatus(
      {
        ...settings([on("claude-code")]),
        operationModels: { ask: { provider: "claude-code", model: "haiku" } },
      },
      machine("engine", true),
    );
    expect(status).toMatchObject({
      unavailable: null,
      provider: "Claude Code",
      runsOn: "Claude Code · haiku on engine",
    });
    // The machines haven't loaded, or it hasn't said: shown as available.
    expect(askStatus(settings([on("claude-code")]), undefined).unavailable).toBeNull();
    expect(askStatus(settings([on("claude-code")]), machine("engine", null)).unavailable).toBeNull();
  });

  it("refuses with no machine connected, and points at the Fleet", () => {
    expect(askStatus(settings([on("claude-code")]), null)).toMatchObject({
      unavailable: "Ask runs on one of your machines, and none is connected.",
      setUp: { entryId: "server.fleet", label: "Open Cortex" },
    });
  });

  it("points the button at the CLI path when the machine can't find the CLI", () => {
    expect(
      askStatus(
        settings([on("claude-code")]),
        machine("engine", false, { cliPaths: { "claude-code": "/opt/claude" } }),
      ),
    ).toMatchObject({
      unavailable: "The Claude Code CLI wasn't found at /opt/claude on engine.",
      setUp: { entryId: "agents.providers.claude-code.cli-path", label: "Set the Claude Code CLI path" },
    });
    expect(askStatus(settings([on("claude-code")]), machine("engine", false)).unavailable).toBe(
      "The Claude Code CLI (claude) wasn't found on engine's PATH.",
    );
  });

  it("opens the CLI path on the card of the machine picked, when it isn't the first", () => {
    // engine's card comes first and carries the provider's own row; devbox, picked and without the CLI, has its own.
    expect(askStatus(settings([on("claude-code")]), machine("devbox", false), "engine")).toMatchObject({
      unavailable: "The Claude Code CLI (claude) wasn't found on devbox's PATH.",
      setUp: { entryId: "agents.providers.machine-devbox.claude-code.cli-path" },
    });
    expect(askStatus(settings([on("claude-code")]), machine("engine", false), "engine").setUp?.entryId).toBe(
      "agents.providers.claude-code.cli-path",
    );
  });

  it("refuses, and points at Providers, when nothing switched on can run it", () => {
    const status = askStatus(settings([on("claude-code", false)]), machine("engine", true));
    expect(status.unavailable).toContain("Ask needs a provider");
    expect(status).toMatchObject({ provider: null, runsOn: null, setUp: PROVIDERS_LIST });
  });
});

describe("askMachine", () => {
  const entry = (name: string, state: MachineProviders["state"]) =>
    ({ machine: { id: name, instanceId: name, name }, state }) as MachineProviders;

  it("takes the first machine that is connected and new enough", () => {
    expect(askMachine([entry("a", "offline"), entry("b", "needsUpdate"), entry("c", "live")])?.machine.name).toBe("c");
    expect(askMachine([entry("a", "offline")])).toBeNull();
  });

  it("takes the machine picked while it can answer, and the first that can once it can't", () => {
    const machines = [entry("a", "live"), entry("b", "unanswered"), entry("c", "offline")];
    expect(askMachines(machines).map((m) => m.machine.name)).toEqual(["a", "b"]);
    expect(askMachine(machines, "b")?.machine.name).toBe("b");
    expect(askMachine(machines, "c")?.machine.name).toBe("a");
    expect(askMachine(machines, "gone")?.machine.name).toBe("a");
  });
});
