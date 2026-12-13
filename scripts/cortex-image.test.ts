import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { CORTEX_IMAGE, imageTags } from "./cortex-image.ts";

it("tags a release with its version and latest", () => {
  expect(imageTags("v1.4.2", "v1.4.2")).toEqual(["1.4.2", "latest"]);
});

it("tags a release candidate with its version only", () => {
  expect(imageTags("v1.5.0-rc.1", "v1.4.2")).toEqual(["1.5.0-rc.1"]);
  // Even if GitHub were told it is the latest release.
  expect(imageTags("v1.5.0-rc.1", "v1.5.0-rc.1")).toEqual(["1.5.0-rc.1"]);
});

it("leaves latest where it is when an older release is built again", () => {
  expect(imageTags("v1.3.0", "v1.4.2")).toEqual(["1.3.0"]);
  expect(imageTags("v1.3.0", "")).toEqual(["1.3.0"]);
});

it("refuses what isn't a release's tag", () => {
  for (const tag of ["", "latest", "pacman", "1.4.2", "v0.0.0"]) expect(imageTags(tag, tag)).toBeNull();
});

it("prints a name a registry takes for each tag, as the release workflow reads them", () => {
  const script = fileURLToPath(new URL("./cortex-image.ts", import.meta.url));
  const out = execFileSync(process.execPath, [script, "v1.4.2", "--latest", "v1.4.2"], { encoding: "utf8" });
  expect(out).toBe(`${CORTEX_IMAGE}:1.4.2\n${CORTEX_IMAGE}:latest\n`);
  expect(CORTEX_IMAGE).toMatch(/^ghcr\.io\/[a-z0-9-]+\/[a-z0-9-]+$/);
});
