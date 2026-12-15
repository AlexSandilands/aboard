import type { GithubAppStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  githubAppDot,
  githubOutcome,
  githubOutcomeNote,
  githubRepositoryRow,
  installedOnText,
  postManifest,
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

describe("the GitHub App in Settings", () => {
  it("is ready only once connected and on every repository", () => {
    expect(githubAppDot(undefined).tone).toBe("muted");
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

  it("posts the manifest to GitHub in a form, as its manifest flow asks", () => {
    const made: Array<Record<string, unknown>> = [];
    const element = (tag: string) => {
      const el: Record<string, unknown> = { tag, children: [] as unknown[] };
      el.append = (child: unknown) => (el.children as unknown[]).push(child);
      el.submit = () => (el.submitted = true);
      made.push(el);
      return el;
    };
    const body = element("body");
    const doc = { createElement: element, body } as unknown as Document;
    postManifest({ action: "https://github.com/settings/apps/new?state=s1", manifest: '{"name":"x"}' }, doc);
    const form = made.find((el) => el.tag === "form")!;
    expect(form).toMatchObject({
      method: "post",
      action: "https://github.com/settings/apps/new?state=s1",
      submitted: true,
    });
    expect(form.children).toEqual([
      expect.objectContaining({ type: "hidden", name: "manifest", value: '{"name":"x"}' }),
    ]);
    expect(body.children).toEqual([form]);
  });
});
