import type { GithubAppStatus, GitHostStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  disconnectEffect,
  ghRows,
  githubDot,
  githubLine,
  githubOutcome,
  githubOutcomeNote,
  githubRepositoryRow,
  githubSetUp,
  installedOnText,
} from "./githubApp.logic";

const connected = (
  repositories: Extract<GithubAppStatus, { state: "connected" }>["repositories"],
): GithubAppStatus => ({
  state: "connected",
  app: {
    slug: "board-acme",
    name: "Board (acme)",
    owner: "acme",
    htmlUrl: "https://github.com/apps/board-acme",
    installUrl: "https://github.com/apps/board-acme/installations/new",
    settingsUrl: "https://github.com/settings/apps/board-acme",
  },
  installations: [],
  repositories,
  error: null,
});
const repo = (state: "ok" | "not_installed" | "error", canMerge = state === "ok") => ({
  repository: "acme/app",
  state,
  canMerge,
  message: state === "error" ? "Bad credentials" : null,
});

/** The dot of a server that has no `gh`. */
const githubAppDot = (app: GithubAppStatus) => githubDot({ app, gh: null });

const gh = (patch: Partial<GitHostStatus> = {}): GitHostStatus => ({
  kind: "github",
  available: true,
  version: "2.96.0",
  authenticated: true,
  error: null,
  accounts: [{ host: "github.com", login: "octo", authenticated: true }],
  ...patch,
});
const missing = gh({ available: false, version: null, authenticated: false, accounts: [] });
const signedOut = gh({ authenticated: false, accounts: [] });

describe("GitHub's line in the list", () => {
  it("says how the server reaches it", () => {
    const none = { state: "none" } as const;
    expect(githubLine(undefined)).toBe("Checking…");
    expect(githubLine({ app: connected([repo("ok")]), gh: gh() })).toBe("1 repository, as Board (acme)");
    expect(githubLine({ app: connected([repo("ok"), repo("ok")]), gh: null })).toBe("2 repositories, as Board (acme)");
    expect(githubLine({ app: none, gh: gh() })).toBe("As octo, through gh");
    expect(githubLine({ app: none, gh: gh({ accounts: [] }) })).toBe("Through gh");
    for (const off of [missing, signedOut, null]) expect(githubLine({ app: none, gh: off })).toBe("Not connected");
  });
});

describe("this computer's gh in Settings", () => {
  it("is ready with no app connected", () => {
    const none = { state: "none" } as const;
    expect(githubDot({ app: none, gh: gh() })).toEqual({ tone: "success", label: "Using gh" });
    expect(githubDot({ app: none, gh: missing })).toEqual({ tone: "warning", label: "gh not found" });
    expect(githubDot({ app: none, gh: signedOut })).toEqual({ tone: "warning", label: "gh not signed in" });
  });

  it("gives way to an app: a connected one is what counts, and one that can't be read is still to be put right", () => {
    expect(githubDot({ app: connected([repo("ok")]), gh: signedOut })).toEqual({ tone: "success", label: "Connected" });
    expect(githubDot({ app: { state: "unreadable" }, gh: gh() }).label).toBe("Connect again");
  });

  it("names the account on each host it is signed in to", () => {
    const rows = ghRows(
      gh({
        accounts: [
          { host: "github.com", login: "octo", authenticated: true },
          { host: "ghe.example.com", login: "octo-work", authenticated: false },
        ],
      }),
    );
    expect(rows).toMatchObject([
      { title: "Using gh as octo on github.com", badge: { text: "Signed in" }, command: null },
      { title: "gh on ghe.example.com", command: "gh auth login --hostname ghe.example.com" },
    ]);
    // The same account on both: only the host tells the rows apart.
    const same = ["github.com", "ghe.example.com"].map((host) => ({ host, login: "octo", authenticated: true }));
    expect(ghRows(gh({ accounts: same })).map((row) => row.title)).toEqual([
      "Using gh as octo on github.com",
      "Using gh as octo on ghe.example.com",
    ]);
    expect(ghRows(gh({ accounts: same.slice(0, 1) }))).toMatchObject([{ title: "Using gh as octo" }]);
    // A gh too old to say as whom.
    expect(ghRows(gh({ accounts: [] }))).toMatchObject([{ title: "Using gh", command: null }]);
  });

  it("says what to do when gh is missing or signed out, an app being the other way", () => {
    for (const [status, badge] of [
      [missing, "Not installed"],
      [signedOut, "Not signed in"],
    ] as const) {
      const rows = ghRows(status);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ title: "GitHub CLI (gh)", badge: { text: badge }, command: "gh auth login" });
      expect(rows[0].description).toContain("or connect a GitHub App");
      expect(ghRows(status, { orApp: false })[0].description).toContain("ign in with the command below.");
      expect(ghRows(status, { orApp: false })[0].description).not.toContain("App");
    }
  });

  it("is set up with a login that works, whichever it is", () => {
    const none = { state: "none" } as const;
    expect(githubSetUp(undefined)).toBeUndefined();
    expect(githubSetUp({ app: none, gh: signedOut })).toBe(false);
    expect(githubSetUp({ app: none, gh: null })).toBe(false);
    expect(githubSetUp({ app: { state: "unreadable" }, gh: null })).toBe(false);
    expect(githubSetUp({ app: none, gh: gh() })).toBe(true);
    expect(githubSetUp({ app: connected([]), gh: null })).toBe(true);
  });
});

describe("disconnecting the app", () => {
  it("says who takes over, or that nobody does", () => {
    expect(disconnectEffect(gh())).toBe(
      "They go on with this computer's gh, so reviews and merges show as octo instead of the app.",
    );
    expect(disconnectEffect(gh({ accounts: [] }))).toContain("show as its account");
    // Another host's account is neither whom it shows as nor a way on: the app is on github.com.
    const work = { host: "ghe.example.com", login: "octo-work", authenticated: true };
    const own = { host: "github.com", login: "octo", authenticated: true };
    expect(disconnectEffect(gh({ accounts: [work, own] }))).toContain("show as octo instead");
    for (const accounts of [[work], [work, { ...own, authenticated: false }]]) {
      expect(disconnectEffect(gh({ accounts }))).toMatch(/^They stop .* until gh is signed in to github\.com/);
    }
    expect(disconnectEffect(signedOut)).toMatch(/^They stop reading and merging .* until gh is signed in/);
    expect(disconnectEffect(null)).toBe("They stop reading and merging pull requests until it is connected again.");
  });
});

describe("the GitHub App in Settings", () => {
  it("is ready only once connected and on every repository", () => {
    expect(githubDot(undefined).tone).toBe("muted");
    expect(githubAppDot({ state: "none" })).toEqual({ tone: "warning", label: "Not connected" });
    expect(githubAppDot({ state: "unreadable" }).label).toBe("Connect again");
    expect(githubAppDot(connected([repo("ok")])).tone).toBe("success");
    expect(githubAppDot(connected([repo("ok"), repo("not_installed")])).label).toBe("Not on every repository");
    expect(githubAppDot({ ...connected([]), error: "timeout" } as GithubAppStatus).label).toBe("Couldn't read the app");
  });

  it("says where it is installed", () => {
    expect(installedOnText([])).toMatch(/^Not installed on any account yet/);
    expect(
      installedOnText([
        { account: "acme", repositorySelection: "all", settingsUrl: "" },
        { account: "alex", repositorySelection: "selected", settingsUrl: "" },
      ]),
    ).toBe("Installed on acme (all repositories) and alex (chosen repositories).");
  });

  it("offers to install it on a repository it doesn't reach, and says when it can't merge there", () => {
    expect(githubRepositoryRow(repo("ok"))).toMatchObject({ badge: { text: "Can merge" }, install: false });
    expect(githubRepositoryRow(repo("ok", false))).toMatchObject({ badge: { text: "Read only" } });
    expect(githubRepositoryRow(repo("not_installed"))).toMatchObject({
      badge: { text: "Not installed" },
      install: true,
    });
    expect(githubRepositoryRow(repo("error")).description).toBe("Bad credentials");
  });

  it("reads GitHub's return to Settings once, and only what it knows", () => {
    expect(githubOutcome("?github=installed")).toBe("installed");
    expect(githubOutcome("?github=whatever")).toBeNull();
    expect(githubOutcome("")).toBeNull();
    expect(githubOutcomeNote("expired").tone).toBe("error");
    expect(githubOutcomeNote("installed").tone).toBe("success");
  });
});
