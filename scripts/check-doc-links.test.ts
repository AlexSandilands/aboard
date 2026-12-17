import { describe, expect, it } from "vitest";
import { anchorsOf, closest, slugOf } from "./check-doc-links.ts";

describe("slugOf", () => {
  it("makes GitHub's slug of headings like the docs'", () => {
    expect(slugOf("From the owner's side")).toBe("from-the-owners-side");
    expect(slugOf("0002 SQLite through `node:sqlite`")).toBe("0002-sqlite-through-nodesqlite");
    expect(slugOf("Roll back and Move back")).toBe("roll-back-and-move-back");
    expect(slugOf("Blocks / blocked by")).toBe("blocks--blocked-by");
    expect(slugOf("Sail — the automations")).toBe("sail--the-automations");
    expect(slugOf("`merge_task_pr`")).toBe("merge_task_pr");
  });

  it("keeps a link's text and an emphasis's words, not their markup", () => {
    expect(slugOf("See [the guide](../guide/sail.md)")).toBe("see-the-guide");
    expect(slugOf("**Bold** and _soft_ words")).toBe("bold-and-soft-words");
    expect(slugOf("A <kbd>Tab</kbd> key")).toBe("a-tab-key");
  });
});

describe("anchorsOf", () => {
  it("numbers repeated headings and takes explicit ids", () => {
    const anchors = anchorsOf(
      ["# Title", "## Code map", "## Code map", "## Code map", '- <a id="no-tools-runs"></a>**No-tools runs.**'].join(
        "\n",
      ),
    );
    expect([...anchors]).toEqual(["title", "code-map", "code-map-1", "code-map-2", "no-tools-runs"]);
  });

  it("skips a # line in a code fence", () => {
    expect([...anchorsOf("# Real\n\n```sh\n# a shell comment\n```\n")]).toEqual(["real"]);
  });
});

describe("closest", () => {
  it("suggests the nearest anchor", () => {
    expect(closest("settings-page", ["the-settings-page", "board-layout", "column-collapse"])).toBe(
      "the-settings-page",
    );
    expect(closest("x", [])).toBeUndefined();
  });
});
