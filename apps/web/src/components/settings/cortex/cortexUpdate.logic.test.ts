import type { CortexRunBy, CortexUpdate, DesktopUpdateState } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { updateStatusView } from "~/components/desktop/desktopUpdate.logic";
import { appUpdateOffer, cortexUpdateView, updateSteps } from "./cortexUpdate.logic";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const release = (version: string) => ({
  version,
  prerelease: version.includes("-"),
  url: `https://github.com/o/r/releases/tag/v${version}`,
  publishedAt: "2026-12-25T10:00:00Z",
});
const update = (over: Partial<CortexUpdate> = {}): CortexUpdate => ({
  version: "1.4.2",
  runBy: "docker",
  checkedAt: "2026-12-27T09:00:00Z",
  release: release("1.5.0"),
  installCommand: null,
  ...over,
});
const view = (over: Partial<CortexUpdate>, { on = true, checking = false } = {}) => {
  const { badge, text } = cortexUpdateView(update(over), { on, checking, now: NOW });
  return [badge?.label ?? null, text];
};

describe("cortexUpdateView", () => {
  it("says whether a newer version is out, and when it was looked for", () => {
    expect(view({})).toEqual(["Update available", "v1.5.0, released 2 days ago."]);
    expect(view({ release: null })).toEqual(["Up to date", "Checked 3 hours ago."]);
  });

  it("never says up to date before the first answer, or with the checks off", () => {
    const none = { release: null, checkedAt: null };
    expect(view(none)[0]).toBeNull();
    expect(view(none, { checking: true })).toEqual(["Checking…", ""]);
    // What was read before the switch went off.
    expect(view({}, { on: false })).toEqual([null, "Not checked while Check for new versions is off."]);
  });

  it("doesn't call an old answer up to date", () => {
    const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60_000).toISOString();
    expect(view({ release: null, checkedAt: daysAgo(1) })[0]).toBe("Up to date");
    const [badge, text] = view({ release: null, checkedAt: daysAgo(40) });
    expect(badge).toBeNull();
    expect(text).toContain("GitHub hasn't answered lately");
  });

  it("leaves the app's own Cortex to the app", () => {
    expect(view({ runBy: "desktop", release: null, checkedAt: null })).toEqual([
      null,
      "Updates with the desktop app, on the computer it runs on.",
    ]);
  });
});

describe("updateSteps", () => {
  const steps = (over: Partial<CortexUpdate>) => updateSteps(update(over));
  const text = (over: Partial<CortexUpdate>) => steps(over)[0]!.text;

  it("gives the service its install command", () => {
    const [step, ...more] = steps({ runBy: "service", installCommand: "curl x | sh" });
    expect(step).toMatchObject({ command: "curl x | sh" });
    expect(step!.text).toContain("restarts Cortex, which ends the agents running on that computer");
    expect(more).toEqual([]);
  });

  it("pulls a Docker image, once a version its file names is changed", () => {
    expect(text({})).toBe(
      "If your Compose file names a version, change it to `:1.5.0`. With `latest` there is nothing to change.",
    );
    expect(steps({})[1]!.command).toBe("docker compose pull && docker compose up -d");
  });

  it("redeploys on Railway", () => {
    expect(text({ runBy: "railway" })).toContain("redeploy the service");
  });

  it.each<CortexRunBy>(["docker", "railway"])("names a pre-release, which latest never is (%s)", (runBy) => {
    const over = { runBy, version: "1.5.0-rc.1" };
    expect(text({ ...over, release: release("1.5.0-rc.2") })).toContain(
      "change the image's tag to `:1.5.0-rc.2`: `latest` is never a pre-release",
    );
    // From a pre-release, which the image names, to the release after it.
    expect(text(over)).toContain("change the image's tag to `:latest`, or to `:1.5.0`");
  });

  it("points anything else at the release page, and gives none where there is nothing to do by hand", () => {
    expect(text({ runBy: "other" })).toContain("release page");
    expect(steps({ runBy: "desktop" })).toEqual([]);
    expect(steps({ runBy: "source" })).toEqual([]);
    expect(steps({ release: null })).toEqual([]);
  });
});

describe("appUpdateOffer", () => {
  const app = (over: Partial<DesktopUpdateState>): DesktopUpdateState => ({
    mode: "self-update",
    disabledReason: null,
    currentVersion: "1.4.2",
    autoCheck: true,
    status: "ready",
    version: "1.5.0",
    percent: null,
    checkedAt: NOW,
    error: null,
    noticeVia: null,
    insiders: false,
    insidersFrom: "setting",
    ...over,
  });

  it("puts the release notes beside Restart to update, with the backup to make first", () => {
    expect(updateStatusView(app({}), NOW).button.action).toBe("install");
    expect(appUpdateOffer(app({}))).toEqual({ notesButton: true });
  });

  it("leaves the notes to the main button of an install that is only told", () => {
    const told = app({ mode: "notice-only", status: "available", noticeVia: "pacman" });
    expect(updateStatusView(told, NOW).button.action).toBe("notes");
    expect(appUpdateOffer(told)).toEqual({ notesButton: false });
  });

  it("offers nothing with nothing to install", () => {
    for (const status of ["idle", "checking", "up-to-date", "downloading", "installing", "error"] as const) {
      expect(appUpdateOffer(app({ status }))).toBeNull();
    }
    expect(appUpdateOffer(app({ mode: "disabled" }))).toBeNull();
  });
});
