import { expect, it } from "vitest";
import { imageTags } from "./cortex-image.ts";

it("tags a release candidate with its version only", () => {
  expect(imageTags("v1.5.0-rc.1", "v1.4.2")).toEqual(["1.5.0-rc.1"]);
  // Even if GitHub were told it is the latest release.
  expect(imageTags("v1.5.0-rc.1", "v1.5.0-rc.1")).toEqual(["1.5.0-rc.1"]);
});

it("leaves latest where it is when an older release is built again", () => {
  expect(imageTags("v1.3.0", "v1.4.2")).toEqual(["1.3.0"]);
  expect(imageTags("v1.3.0", "")).toEqual(["1.3.0"]);
});
