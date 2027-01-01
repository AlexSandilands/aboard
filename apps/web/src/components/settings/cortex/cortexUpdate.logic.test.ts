import { type CortexUpdate } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { nextReadMs } from "~/state/cortexUpdate";
import { canCheckNow, updateOutcomeView, updateWay } from "./cortexUpdate.logic";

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
});
