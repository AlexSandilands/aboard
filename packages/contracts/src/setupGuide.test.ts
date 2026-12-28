import { describe, expect, it } from "vitest";
import { FsBrowseOperationResult } from "./fleet/machineFolders.ts";
import { ProviderStatus } from "./providers/providers.ts";
import { GITHUB_APP_CONNECT_PATH } from "./githubApp.ts";
import { connectFromSetup, SetupGuide, setupGithubPage } from "./setupGuide.ts";

describe("what a runner from before the setup guide sends", () => {
  it("is taken as it is, with what it can't say left out", () => {
    const listing = { path: "/home/kay", parentPath: "/home", entries: [{ name: "app", fullPath: "/home/kay/app" }] };
    expect(FsBrowseOperationResult.parse(listing)).toEqual(listing);
    const provider = { id: "codex", cli: null, mcp: null, t3: null, models: null };
    expect(ProviderStatus.parse(provider)).toEqual(provider);
  });
});

it("comes back from GitHub to its step, with where that was opened from and what was picked on Sail's", () => {
  expect(connectFromSetup({ from: [], set: undefined })).toBe(`${GITHUB_APP_CONNECT_PATH}?from=setup`);
  expect(connectFromSetup({ from: ["settings", "sail"], set: "assist" })).toBe(
    `${GITHUB_APP_CONNECT_PATH}?from=setup&via=settings&via=sail&set=assist`,
  );
  const page = (query: { via?: string[]; set?: string }) =>
    setupGithubPage({ from: "setup", via: undefined, set: undefined, ...query });
  expect(page({})).toBe("/setup?step=github");
  expect(page({ via: ["sail"], set: "assist" })).toBe("/setup?step=github&from=%5B%22sail%22%5D&set=assist");
  expect(page({ set: "everything" })).toBe("/setup?step=github");
});

describe("SetupGuide", () => {
  it("takes some of what can be silenced, and nothing that can't", () => {
    const guide = { path: null, quiet: { backup: true }, buttonDismissed: false, opened: true };
    expect(SetupGuide.parse(guide)).toEqual(guide);
    expect(SetupGuide.safeParse({ ...guide, quiet: { themes: true } }).success).toBe(false);
  });
});
