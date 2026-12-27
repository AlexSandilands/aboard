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
  mcpProviderItems,
  mcpProviderSelect,
  offeredHandoffTargets,
  patchProvider,
  providerNotes,
  hasProviderOn,
  shownProviders,
  versionOf,
  withProvider,
} from "./providers.logic";

/** Claude Code as a machine finds it. */
const agent = (patch: { cli?: Partial<NonNullable<ProviderStatus["cli"]>> } = {}): ProviderStatus => ({
  id: "claude-code",
  cli: { found: true, path: "/bin/claude", version: "2.1.30 (Claude Code)", error: null, ...patch.cli },
  mcp: null,
  t3: null,
  models: null,
});

const on = (id: ProviderSetting["id"], enabled = true): ProviderSetting => ({ id, enabled, cliPath: null });

describe("versionOf", () => {
  it("takes the number out of what the CLI prints", () => {
    expect(versionOf("2.1.30 (Claude Code)")).toBe("v2.1.30");
    expect(versionOf("copilot 1.0.3-beta.2")).toBe("v1.0.3-beta.2");
    expect(versionOf("unknown")).toBe("unknown");
  });
});

describe("the providers setting", () => {
  it("adds at the end and switches without touching the others", () => {
    const list = [on("codex")];
    expect(withProvider(list, "t3-code")).toEqual([on("codex"), on("t3-code")]);
    expect(withProvider(list, "codex")).toEqual(list);
    expect(patchProvider(list, "codex", { enabled: false, cliPath: "/opt/codex" })).toEqual([
      { id: "codex", enabled: false, cliPath: "/opt/codex" },
    ]);
  });

  it("offers the offered harnesses that are added and on to the model pickers", () => {
    expect(activeHarnesses({ providers: [on("t3-code"), on("antigravity"), on("codex", false)] })).toEqual([
      "antigravity",
    ]);
    // The Copilot CLI isn't offered (ADR 0022): a stored entry never reaches a picker.
    expect(activeHarnesses({ providers: [on("copilot-cli")] })).toEqual([]);
    expect(activeHarnesses(undefined)).toEqual([]);
  });

  it("tells whether a provider is on, not only added", () => {
    expect(hasProviderOn([on("codex", false), on("t3-code")])).toBe(true);
    expect(hasProviderOn([on("codex", false), on("t3-code", false)])).toBe(false);
    expect(hasProviderOn([on("copilot-cli")])).toBe(false);
    expect(hasProviderOn([])).toBe(false);
  });

  it("never lists a stored provider the board doesn't offer", () => {
    expect(shownProviders([on("copilot-cli", false), on("codex")])).toEqual([on("codex")]);
  });
});

describe("a provider's notes", () => {
  it("tells the user where Codex keeps a lockdown only in part, and nothing for a provider that keeps them all", () => {
    expect(providerNotes("codex")).toEqual([
      expect.stringMatching(/^Codex can confine its file reads only on Linux/),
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
});

describe("the provider for the user's own MCP servers", () => {
  const switchedOn = (...ids: ProviderSetting["id"][]) => ids.map((id) => ({ id, enabled: true }));

  it("offers each provider switched on, never one the board doesn't offer", () => {
    const providers = [...switchedOn("claude-code", "copilot-cli"), { id: "codex" as const, enabled: false }];
    expect(mcpProviderItems({ providers }).map((item) => item.value)).toEqual(["claude-code"]);
  });

  const jira = (lists: Partial<Record<AgentHarness, string[] | null>>) => ({
    servers: ["jira"],
    lists,
    pinned: [],
    any: true,
  });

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
    expect(
      mcpProviderSelect({ providers }, "codex", { servers: [], lists: { codex: [] }, pinned: [], any: true }).warning,
    ).toBeNull();
  });

  it("warns about the machine it is bound to, and wants several servers on one machine", () => {
    const providers = switchedOn("claude-code", "codex");
    const pinned = [
      { machine: "desk", lists: { codex: ["jira"], "claude-code": [] } },
      { machine: "laptop", lists: { codex: [], "claude-code": [] } },
    ];
    const has = { ...jira({ codex: ["jira"], "claude-code": [] }), pinned, any: false };
    expect(mcpProviderSelect({ providers }, "codex", has).warning).toBe(
      '"jira" isn\'t installed in Codex on laptop: set it up there, or choose Automatic.',
    );
    expect(mcpProviderSelect({ providers }, null, has).warning).toBe(
      'No provider has "jira" on laptop (looked in Claude Code, Codex): set it up in one of them.',
    );
    expect(mcpProviderSelect({ providers }, null, { ...has, pinned: pinned.slice(0, 1) }).warning).toBeNull();

    const split = { servers: ["jira", "github"], lists: { codex: ["jira"], "claude-code": [] }, pinned: [], any: true };
    expect(mcpProviderSelect({ providers }, "codex", split).warning).toBe(
      'Codex doesn\'t have all of "jira", "github" on one machine: set up what\'s missing there, or choose Automatic.',
    );
    expect(mcpProviderSelect({ providers }, null, split).warning).toBe(
      'No provider has "jira", "github" on one machine (looked in Claude Code, Codex): set them up in one of them.',
    );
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
        modelTiers: { ...EMPTY_MODEL_TIERS, light: { description: null, t3: null, cli: { "claude-code": "haiku" } } },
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
