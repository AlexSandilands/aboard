import { describe, expect, it } from "vitest";
import { FsBrowseOperationResult } from "./fleet/machineFolders.ts";
import { ProviderStatus } from "./providers/providers.ts";
import { SetupGuide } from "./setupGuide.ts";

describe("what a runner from before the setup guide sends", () => {
  it("is taken as it is, with what it can't say left out", () => {
    const listing = { path: "/home/kay", parentPath: "/home", entries: [{ name: "app", fullPath: "/home/kay/app" }] };
    expect(FsBrowseOperationResult.parse(listing)).toEqual(listing);
    const provider = { id: "codex", cli: null, mcp: null, t3: null, models: null };
    expect(ProviderStatus.parse(provider)).toEqual(provider);
  });
});

describe("SetupGuide", () => {
  it("takes some of what can be silenced, and nothing that can't", () => {
    const guide = { path: null, quiet: { backup: true }, buttonDismissed: false, opened: true };
    expect(SetupGuide.parse(guide)).toEqual(guide);
    expect(SetupGuide.safeParse({ ...guide, quiet: { themes: true } }).success).toBe(false);
  });
});
