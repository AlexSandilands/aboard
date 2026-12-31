import { T3_NOT_ANSWERING } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const start = async () => {
  const line = await commandLine();
  const { integrations } = line.server.host.contexts()[0]!;
  const engine = line.services.fleet.add({
    instanceId: "11111111-1111-4111-8111-111111111111",
    name: "engine",
    routes: [{ kind: "socket", deviceId: line.machineId }],
  });
  return { ...line, integrations, engine };
};

describe("models", () => {
  it("shows what each kind of work runs on, and changes one", async () => {
    const { services, own } = await commandLine();
    expect((await own("models list")).text).toMatch(/pr-review +PR review +the default, Standard tier/);
    const set = async (name: string, model: string | null, more = {}) => own("models set", { name, model, ...more });
    expect((await set("pr-review", "deep")).text).toBe("PR review: the default, Standard tier → Deep tier");
    expect(services.settings.get().operationModels).toEqual({ prReview: { tier: "deep" } });
    await set("PR review", "claude-code:claude-opus-5-6", { effort: "high" });
    expect(services.settings.get().operationModels.prReview).toEqual({
      provider: "claude-code",
      model: "claude-opus-5-6",
      effort: "high",
    });
    expect((await set("prReview", null)).state).toBe("done");
    expect(services.settings.get().operationModels).toEqual({});
  });

  it("changes what a tier stands for, and leaves the rest of it", async () => {
    const { services, own } = await commandLine();
    const set = async (args: Record<string, unknown>) => own("models set", { name: "deep", ...args });
    await set({ model: "claude-code:claude-opus-5-6", effort: "high", description: "The big one" });
    expect((await set({ model: "Codex:gpt-6", prefer: "codex" })).text).toBe(
      "Deep: The big one, claude-code:claude-opus-5-6 (high) → The big one, claude-code:claude-opus-5-6 (high), codex:gpt-6, Codex first",
    );
    await set({ model: "claude-code:none", prefer: null });
    expect(services.settings.get().modelTiers.deep).toEqual({
      description: "The big one",
      t3: null,
      cli: { codex: "gpt-6" },
    });
    services.settings.update({
      modelProfiles: [{ id: "fast", name: "Fast one", labels: ["ui"], description: null, t3: null }],
    });
    expect((await own("models set", { name: "Fast one", model: "codex:gpt-6-mini" })).state).toBe("done");
    expect(services.settings.get().modelProfiles).toMatchObject([
      { id: "fast", name: "Fast one", labels: ["ui"], cli: { codex: "gpt-6-mini" } },
    ]);
  });

  it("refuses what names no work or model, and has an agent's wait", async () => {
    const { agent, own, answer, services } = await commandLine();
    const refusal = async (args: Record<string, unknown>) => (await own("models set", args)).error;
    expect(await refusal({ name: "dreaming", model: "deep" })).toContain("There are: reviewer");
    expect(await refusal({ name: "pr-review", model: "clever" })).toContain("There is no model clever");
    expect(await refusal({ name: "pr-review", model: "acme:clever" })).toContain("There is no provider acme");
    expect(await refusal({ name: "pr-review", model: "deep", effort: "high" })).toContain("--effort goes with");
    expect(await refusal({ name: "pr-review" })).toContain("Say which model");
    expect(await refusal({ name: "deep", model: "claude-opus-5-6" })).toContain("claude-code:claude-opus-5-6");
    const asked = await agent("models set", { name: "pr-review", model: "deep" });
    expect(asked.run?.question?.facts).toEqual([
      { label: "PR review", value: "the default, Standard tier → Deep tier" },
    ]);
    await answer(asked);
    expect(services.settings.get().operationModels).toEqual({ prReview: { tier: "deep" } });
  });
});

describe("providers, GitHub and T3 Code", () => {
  it("shows each machine's programs, and asks again only on a rescan", async () => {
    const { own, integrations } = await start();
    const read = vi.spyOn(integrations.machineProviders, "read").mockResolvedValue({
      machines: [
        {
          machine: { id: "m", instanceId: "i", name: "engine" },
          state: "live",
          error: null,
          lastSeenAt: null,
          cliPaths: {},
          report: {
            providers: {
              ok: true,
              readAt: new Date().toISOString(),
              value: {
                mcpUrl: "",
                checkedAt: "",
                providers: [
                  {
                    id: "codex",
                    cli: { found: true, path: "/bin/codex", version: "0.173.0", error: null },
                    mcp: { registered: true, connected: null, scope: null, name: null, detail: null },
                    t3: null,
                    models: null,
                  },
                ],
              },
            },
          },
        },
      ],
    });
    expect((await own("providers list")).text).toMatch(/engine\n +Codex +not added +0\.173\.0 +reaches the board/);
    expect(read.mock.calls[0]![0]).toMatchObject({ refresh: false });
    expect((await own("providers rescan", { machine: "engine" })).state).toBe("done");
    expect(read.mock.calls[1]![0]).toMatchObject({ refresh: true });
    expect((await own("t3 status")).text).toContain("it hasn't said");
    expect((await own("providers list", { machine: "mars" })).error).toContain('No connected machine is called "mars"');
  });

  it("tells a T3 Code that doesn't answer from one that isn't running", async () => {
    const { own, integrations } = await start();
    const none = { detected: false, origin: null, environmentId: null, label: null, tokenSet: true };
    const says = async (error: string | null) => {
      const t3 = { ...none, liveStatus: "off" as const, error };
      vi.spyOn(integrations.machineProviders, "read").mockResolvedValue({
        machines: [
          {
            machine: { id: "m", instanceId: "i", name: "engine" },
            state: "live",
            error: null,
            lastSeenAt: null,
            cliPaths: {},
            report: {
              providers: {
                ok: true,
                readAt: new Date().toISOString(),
                value: {
                  mcpUrl: "",
                  checkedAt: "",
                  providers: [{ id: "claude-code", cli: null, mcp: null, t3, models: null }],
                },
              },
            },
          },
        ],
      });
      return (await own("t3 status")).text?.trim();
    };
    expect(await says(null)).toMatch(/^engine +not running$/);
    expect(await says(T3_NOT_ANSWERING)).toMatch(/^engine +not answering$/);
  });

  it("disconnects GitHub only on a yes on the board, the owner's own too", async () => {
    const { own, answer, integrations } = await start();
    expect((await own("github status")).text).toContain("No GitHub App is connected.");
    expect((await own("github disconnect")).error).toBe("No GitHub App is connected");
    const app = integrations.githubApp!;
    vi.spyOn(app, "connected").mockReturnValue("ok");
    const disconnect = vi.spyOn(app, "disconnect").mockReturnValue(undefined);
    const asked = await own("github disconnect");
    expect(asked.state).toBe("waiting");
    expect(disconnect).not.toHaveBeenCalled();
    expect((await answer(asked)).state).toBe("done");
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("adds a project to T3 Code where it isn't, and says where it couldn't", async () => {
    const { own, services, integrations } = await start();
    services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const t3 = vi.spyOn(integrations.machineProjects, "t3");
    const add = vi.spyOn(integrations.machineProjects, "addToT3");
    const missing = { state: "not-in-t3", t3Project: null, via: null, canAdd: true, detail: null } as const;
    t3.mockResolvedValue(missing);
    add.mockResolvedValueOnce({ ...missing, state: "in-t3", canAdd: false });
    expect((await own("t3 add", { projectId: "App" })).text).toBe("Added App to T3 Code on 1 machine: engine.");
    add.mockRejectedValueOnce(new Error("T3 Code said no"));
    expect((await own("t3 add", { projectId: "App" })).error).toBe("engine: T3 Code said no");
    t3.mockResolvedValue({ ...missing, canAdd: false, detail: "T3 Code isn't running there" });
    expect((await own("t3 add", { projectId: "App" })).error).toContain("T3 Code isn't running there");
  });
});
