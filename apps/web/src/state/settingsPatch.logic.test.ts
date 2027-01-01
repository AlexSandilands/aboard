import type { AppSettings, UpdateSettingsInput } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { applySettingsPatch } from "./settingsPatch.logic";
import { SETTINGS_QUERY_KEY, settingsWriteOptions, withPendingSettingsWrites } from "./settingsWrites";

/** The fields these tests read; the rest of AppSettings plays no part in the merges. */
const baseSettings = (): AppSettings =>
  ({
    githubPolling: true,
    providers: [{ id: "claude-code", enabled: true, cliPath: null }],
    handoffMenus: { "claude-code": true, codex: true },
    operationModels: { improve: { tier: "light" }, orchestrate: { tier: "deep" } },
    modelTiers: {
      light: { description: null, t3: null },
      standard: { description: "Everyday", t3: null },
      deep: { description: null, t3: null },
    },
    notifications: { switches: { needs_you: true, pull_requests: true } },
    setupGuide: { path: "me", quiet: { github: true }, buttonDismissed: false, opened: true },
    keybindings: { "board.search": "mod+k" },
    machineName: "laptop",
    machineNameIsDefault: true,
    t3TokenSet: false,
  }) as unknown as AppSettings;

describe("applySettingsPatch", () => {
  it("never caches the token", () => {
    const next = applySettingsPatch(baseSettings(), { t3Token: "secret" });
    expect(next.t3TokenSet).toBe(true);
    expect(next).not.toHaveProperty("t3Token");
    expect(applySettingsPatch(next, { t3Token: null }).t3TokenSet).toBe(false);
  });
});

/** A fake server holding the settings, whose replies the test releases one at a time. */
function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let stored = baseSettings();
  // Reads like useSettings: the server's copy with the writes in flight on top.
  queryClient.setQueryDefaults(SETTINGS_QUERY_KEY, {
    queryFn: async () => withPendingSettingsWrites(queryClient, stored),
  });
  queryClient.setQueryData(SETTINGS_QUERY_KEY, stored);
  const replies: Array<() => void> = [];
  const failures: Error[] = [];
  const save = vi.fn<(input: UpdateSettingsInput) => Promise<AppSettings>>(
    (input: UpdateSettingsInput) =>
      new Promise<AppSettings>((resolve, reject) => {
        replies.push(() => {
          if (input.githubPolling === false) return reject(new Error("refused"));
          stored = applySettingsPatch(stored, input);
          resolve(stored);
        });
      }),
  );
  const options = settingsWriteOptions(queryClient, save, (error) => failures.push(error));
  const write = (input: UpdateSettingsInput) =>
    new MutationObserver(queryClient, options).mutate(input).catch(() => undefined);
  const cached = () => queryClient.getQueryData<AppSettings>(SETTINGS_QUERY_KEY)!;
  /** Lets the next queued request reach the fake server. */
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { queryClient, save, write, cached, replies, failures, flush };
}

describe("settings writes", () => {
  it("reach the server one at a time, in order, and an early reply doesn't undo a later edit", async () => {
    const { write, cached, replies, save, flush } = setup();
    const first = write({ handoffMenus: { codex: false } });
    const second = write({ operationModels: { improve: null } });
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    replies.shift()!();
    await first;
    // The first reply knows nothing of the second edit, which is still on screen.
    expect(cached().handoffMenus.codex).toBe(false);
    expect(cached().operationModels).not.toHaveProperty("improve");
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    replies.shift()!();
    await second;
    expect(cached().operationModels).not.toHaveProperty("improve");
  });
});
