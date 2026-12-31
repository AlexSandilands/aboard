import { type CortexRunBy, type CortexUpdate, type DesktopUpdateState, updateSteps } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { updateStatusView } from "~/components/desktop/desktopUpdate.logic";
import { nextReadMs } from "~/state/cortexUpdate";
import {
  appUpdateOffer,
  canCheckNow,
  cortexUpdateView,
  imageNote,
  pageIsOld,
  updateOutcomeView,
  updateProgressView,
  updateWay,
} from "./cortexUpdate.logic";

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
  upcoming: null,
  installCommand: null,
  updatesItself: false,
  progress: null,
  outcome: null,
  hostUrl: null,
  image: null,
  ...over,
});
const view = (over: Partial<CortexUpdate>, { on = true, checking = false } = {}) => {
  const { badge, text } = cortexUpdateView(update(over), { on, checking, now: NOW, locale: "en-US" });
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

  it("says which version is out and from when, while it is too new to install", () => {
    const soon = NOW + 50 * 60_000;
    const upcoming = { ...release("1.5.0"), installableAt: new Date(soon).toISOString() };
    const [badge, text] = view({ release: null, upcoming });
    expect(badge).toBeNull();
    // In the reader's own zone, wherever this runs.
    const time = new Date(soon).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    expect(text).toBe(`v1.5.0 is out. You can install it from ${time}.`);
    // One that can be installed now comes first.
    expect(view({ upcoming })[0]).toBe("Update available");
    expect(view({ release: null, upcoming }, { on: false })[1]).toContain("Not checked");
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

it("has Check now where this Cortex asks GitHub itself, until it updates", () => {
  for (const runBy of ["service", "docker", "railway", "other"] as const) {
    expect(canCheckNow(update({ runBy }), true)).toBe(true);
    expect(canCheckNow(update({ runBy, release: null, checkedAt: null }), true)).toBe(true);
  }
  expect(canCheckNow(update(), false)).toBe(false);
  expect(canCheckNow(update({ runBy: "desktop" }), true)).toBe(false);
  expect(canCheckNow(update({ runBy: "source" }), true)).toBe(false);
  const progress = { state: "downloading" as const, version: "1.5.0", waitingFor: [] };
  expect(canCheckNow(update({ progress }), true)).toBe(false);
});

it("reads again as soon as a version that was too new can be installed", () => {
  const usual = nextReadMs(update(), NOW);
  const inMinutes = (minutes: number) =>
    nextReadMs(
      update({
        release: null,
        upcoming: { ...release("1.5.0"), installableAt: new Date(NOW + minutes * 60_000).toISOString() },
      }),
      NOW,
    );
  expect(inMinutes(90)).toBe(usual);
  expect(inMinutes(3)).toBe(3 * 60_000 + 1_000);
  // This computer's clock is ahead of the server's: not at once, over and over.
  expect(inMinutes(-1)).toBe(60_000);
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

describe("a Cortex an image runs", () => {
  const image = { version: "1.4.2", volume: true };
  const tried = {
    result: "failed" as const,
    from: "1.4.2",
    to: "1.5.0",
    at: "2026-12-24T12:00:00Z",
    why: "it needs a new image",
    cameBack: false,
    needsImage: true,
  };

  it("has the button wherever it runs, with the steps as the other way", () => {
    for (const runBy of ["docker", "railway"] as const) {
      expect(updateWay(update({ runBy, image, updatesItself: true }))).toEqual({
        button: true,
        steps: "other",
        why: null,
      });
    }
    expect(updateWay(update({ runBy: "service", updatesItself: true }))).toMatchObject({ button: true, steps: "none" });
    expect(updateWay(update({ runBy: "service" }))).toEqual({ button: false, steps: "only", why: null });
    expect(updateWay(update({ image, updatesItself: true, release: null }))).toBeNull();
  });

  it("has only the steps without a volume, and says why", () => {
    const way = updateWay(update({ image: { ...image, volume: false } }));
    expect(way).toMatchObject({ button: false, steps: "only", why: expect.stringContaining("isn't on a volume") });
  });

  it("has only the steps for a version that needs a new image, and the button for the one after it", () => {
    const needs = update({ image, updatesItself: true, outcome: tried });
    expect(updateWay(needs)).toEqual({ button: false, steps: "only", why: null });
    expect(updateOutcomeView(needs, NOW)).toMatchObject({
      tone: "warning",
      title: "v1.5.0 needs a new image, so Cortex can't install it by itself. Nothing has changed.",
    });
    const later = { ...needs, release: release("1.6.0") };
    expect(updateWay(later)?.button).toBe(true);
    expect(updateOutcomeView(later, NOW)).toBeNull();
  });

  it("says when the image isn't the version that runs", () => {
    expect(imageNote(update({ image }))).toBeNull();
    expect(imageNote(update())).toBeNull();
    expect(imageNote(update({ image, version: "1.5.0" }))).toContain("The image is still v1.4.2");
  });

  it("speaks of its container and your machines, not of a computer of its own", () => {
    const at = (state: "waiting" | "restarting") =>
      updateProgressView(update({ image, progress: { state, version: "1.5.0", waitingFor: [] } }), false)!.text;
    expect(at("waiting")).toContain("Your machines go on");
    expect(at("waiting")).not.toContain("computer");
    expect(at("restarting")).toContain("start its container again");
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

describe("updateProgressView", () => {
  const at = (state: "downloading" | "waiting" | "restarting", waitingFor: string[] = [], away = false) =>
    updateProgressView(update({ progress: { state, version: "1.5.0", waitingFor } }), away)!;

  it("names what it waits for, and can be cancelled until it restarts", () => {
    expect(updateProgressView(update(), true)).toBeNull();
    expect(at("downloading")).toMatchObject({ title: "Downloading v1.5.0…", canCancel: true });
    expect(at("waiting", ["#1 One"])).toMatchObject({ title: "Waiting for 1 run to end", waitingFor: ["#1 One"] });
    expect(at("waiting", ["#1 One", "#2 Two"])).toMatchObject({ title: "Waiting for 2 runs to end", canCancel: true });
    expect(at("waiting").title).toBe("Installing v1.5.0…");
    expect(at("restarting")).toMatchObject({ title: "Restarting with v1.5.0…", canCancel: false });
  });

  it("takes a server that doesn't answer for the restart, whatever it said last", () => {
    expect(at("waiting", ["#1 One"], true)).toEqual(at("restarting"));
    expect(at("restarting").text).toContain("v1.4.2 comes back");
  });
});

describe("updateOutcomeView", () => {
  const outcome = {
    result: "failed" as const,
    from: "1.4.2",
    to: "1.5.0",
    at: "2026-12-24T12:00:00Z",
    why: "it broke",
    cameBack: true,
  };
  it("says what runs now and why, until it is tried again", () => {
    expect(updateOutcomeView(update(), NOW)).toBeNull();
    expect(updateOutcomeView(update({ outcome }), NOW)).toEqual({
      tone: "error",
      title: "The update to v1.5.0 didn't work. v1.4.2 is back, with your data from before it.",
      text: "It broke",
    });
    const early = updateOutcomeView(update({ outcome: { ...outcome, cameBack: false } }), NOW);
    expect(early?.title).toContain("Nothing has changed");
    const without = updateOutcomeView(update({ outcome: { ...outcome, dataLeft: true } }), NOW);
    expect(without?.title).toContain("v1.4.2 is back, but not your data from before it.");
  });

  it("says for a day that one worked", () => {
    const done = { ...outcome, result: "done" as const, why: null, cameBack: false };
    expect(updateOutcomeView(update({ outcome: done }), NOW)).toBeNull();
    const now = { ...done, at: "2026-12-27T11:00:00Z" };
    expect(updateOutcomeView(update({ outcome: now }), NOW)?.title).toBe("Updated from v1.4.2 to v1.5.0.");
  });
});

it("knows a page that was open through an update, but not one built from source", () => {
  expect(pageIsOld(update({ version: "1.5.0" }), "1.4.2")).toBe(true);
  expect(pageIsOld(update({ version: "1.5.0" }), "1.5.0")).toBe(false);
  expect(pageIsOld(update({ version: "1.5.0" }), "0.0.0")).toBe(false);
});

it("links to the service on Railway when it is known", () => {
  const railway = { runBy: "railway" as const, hostUrl: "https://railway.com/project/p/service/s" };
  expect(updateSteps(update(railway))[0]?.link?.href).toBe(railway.hostUrl);
  expect(updateSteps(update({ ...railway, hostUrl: null }))[0]).not.toHaveProperty("link");
});
