import { readFileSync } from "node:fs";
import { WINDOW_CONTROLS_META } from "@repo/contracts";
import { expect, it } from "vitest";

it("tells the desktop app in its HTML that it makes room for a Mac's traffic lights", () => {
  const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  expect(html).toContain(`<meta name="${WINDOW_CONTROLS_META}" content="start end" />`);
});
