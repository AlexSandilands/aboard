import { type CortexUpdate } from "@repo/contracts";
import { expect, it } from "vitest";
import { canCheckNow, cortexUpdateView, updateWay } from "./cortexUpdate.logic";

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

const image = { version: "1.4.2", volume: true };
const needsImage = {
  result: "failed" as const,
  from: "1.4.2",
  to: "1.5.0",
  at: "2026-12-24T12:00:00Z",
  why: "it needs a new image",
  cameBack: false,
  needsImage: true,
};

it.each<[string, Partial<CortexUpdate>, ReturnType<typeof way>]>([
  ["a service that updates itself", { runBy: "service", updatesItself: true }, "button"],
  ["a service that can't", { runBy: "service" }, "steps"],
  ["Docker", { runBy: "docker", image, updatesItself: true }, "button and steps"],
  ["Railway", { runBy: "railway", image, updatesItself: true }, "button and steps"],
  ["an image without a volume", { image: { ...image, volume: false } }, "steps, with why"],
  ["a version that needs a new image", { image, updatesItself: true, outcome: needsImage }, "steps"],
  [
    "the version after that one",
    { image, updatesItself: true, outcome: needsImage, release: release("1.6.0") },
    "button and steps",
  ],
  ["anything else", { runBy: "other" }, "steps"],
  ["nothing new", { image, updatesItself: true, release: null }, null],
])("has a way to install a new version: %s", (_, over, expected) => {
  expect(way(update(over))).toBe(expected);
});

it("can look for a new version wherever this Cortex asks GitHub itself, until it updates", () => {
  const askedBy = (runBy: CortexUpdate["runBy"]) => canCheckNow(update({ runBy, release: null }), true);
  expect((["service", "docker", "railway", "other"] as const).map(askedBy)).toEqual([true, true, true, true]);
  expect((["desktop", "source"] as const).map(askedBy)).toEqual([false, false]);
  const progress = { state: "downloading" as const, version: "1.5.0", waitingFor: [] };
  expect(canCheckNow(update({ progress }), true)).toBe(false);
});

it("names a newer version that isn't ready, beside one that is, unless the answer is old", () => {
  const upcoming = release("1.6.0");
  const text = (over: Partial<CortexUpdate>, now = "2026-12-27T10:00:00Z") =>
    cortexUpdateView(update({ upcoming, ...over }), { on: true, checking: false, now: Date.parse(now) }).text;
  const building = "v1.6.0 is out, but its files aren't all there yet.";
  expect(text({ release: null })).toBe(building);
  expect(text({})).toMatch(/^v1\.5\.0, released .*\. v1\.6\.0 is out/);
  expect(text({}, "2027-01-02T10:00:00Z")).not.toContain("1.6.0");
  expect(text({ release: null }, "2027-01-02T10:00:00Z")).toContain("GitHub hasn't answered lately");
});

/** What the page offers, in words. */
function way(of: CortexUpdate) {
  const found = updateWay(of);
  if (!found) return null;
  const { button, steps, why } = found;
  if (button) return steps === "other" ? "button and steps" : "button";
  if (steps !== "only") return "nothing";
  return why ? "steps, with why" : "steps";
}
