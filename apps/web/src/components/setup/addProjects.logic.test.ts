import type { FsBrowseResult } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  addLabel,
  allAdded,
  folderLine,
  folderName,
  folderRows,
  folderToAdd,
  readAddresses,
  searchRows,
  startFolder,
  wrongToSay,
} from "./addProjects.logic";

type Entry = FsBrowseResult["entries"][number];
const entry = (name: string, over: Partial<Entry> = {}): Entry => ({ name, fullPath: `/home/robin/${name}`, ...over });
const listing = (entries: Entry[], over: Partial<FsBrowseResult> = {}): FsBrowseResult => ({
  path: "/home/robin",
  parentPath: "/home",
  entries,
  ...over,
});

describe("the folders to pick from", () => {
  it("opens where the code is, or at home", () => {
    expect(startFolder(listing([entry("Desktop"), entry("work"), entry("Projects")]))).toBe("/home/robin/Projects");
    expect(startFolder(listing([entry("Desktop")]))).toBe("/home/robin");
  });

  it("puts repositories first and knows those on the board, by repository or by folder", () => {
    const rows = folderRows(
      listing([
        entry("notes", { git: false, repository: null }),
        entry("recipes", { git: false, repository: null }),
        entry("trail", { git: true, repository: "github.com/robin/trail" }),
        entry("local", { git: true, repository: null }),
      ]),
      "m1",
      [
        { title: "Trail map", repository: "github.com/robin/trail" },
        { title: "Recipes", repository: null, onMachine: { machineId: "m1", folder: "/home/robin/recipes/" } },
        { title: "Notes", repository: null, onMachine: { machineId: "m2", folder: "/home/robin/notes" } },
      ],
    );
    expect(rows.map((r) => [r.name, r.project])).toEqual([
      ["trail", "Trail map"],
      ["local", null],
      ["notes", null],
      ["recipes", "Recipes"],
    ]);
    expect(rows.map((r) => folderLine(r, true))).toEqual([
      "Added already",
      "Git repository",
      "No git repository. Sail works in the folder itself, one task at a time",
      "Added already. Sail works in the folder itself, one task at a time",
    ]);
    expect(folderLine(rows[2]!, false)).toBe("No git repository");
    expect(searchRows(rows, " ROBIN/tr").map((r) => r.name)).toEqual(["trail"]);
  });

  it("offers the opened folder itself when it is a repository", () => {
    const rows = folderRows(
      listing([entry("src", { git: true })], { path: "/home/robin/trail", repository: "github.com/robin/trail" }),
      "m1",
      [],
    );
    expect(rows.map((r) => [r.name, r.path])).toEqual([
      ["trail", "/home/robin/trail"],
      ["src", "/home/robin/src"],
    ]);
  });

  it("claims nothing for a machine that doesn't say which are repositories", () => {
    const [row] = folderRows(listing([entry("trail")]), "m1", []);
    expect(folderLine(row!, true)).toBe("/home/robin/trail");
  });

  it("names a folder by its last part, on Windows too", () => {
    expect(folderToAdd("m1", "C:\\code\\trail").name).toBe("trail");
    expect(folderName("/")).toBe("/");
  });
});

describe("repository addresses", () => {
  it("reads each line in any form, once", () => {
    const text = "robin/trail\nhttps://github.com/robin/trail.git\n\ngit@gitlab.com:robin/notes.git\nnope\nacme/site";
    const read = readAddresses(text, [{ title: "Site", repository: "github.com/acme/site" }]);
    expect(read.add).toEqual([
      { name: "trail", input: { repository: "github.com/robin/trail" } },
      { name: "notes", input: { repository: "gitlab.com/robin/notes" } },
    ]);
    expect(read).toMatchObject({ there: ["Site"], wrong: ["nope"] });
  });

  it("passes over no line that isn't one, also in a paste that doesn't end in a new line", () => {
    const text = "robin/trail\nnope";
    const { add, wrong } = readAddresses(text, []);
    expect(add).toHaveLength(1);
    // The last may still be being typed; leaving the box, as for the button, settles it.
    expect(wrongToSay(text, wrong, false)).toEqual([]);
    expect(wrongToSay(text, wrong, true)).toEqual(["nope"]);
    expect(wrongToSay(`${text}\n`, wrong, false)).toEqual(["nope"]);
    expect(wrongToSay("nope\nrobin/trail", ["nope"], false)).toEqual(["nope"]);
    // The step stays, though the other was added.
    expect(allAdded([], wrong)).toBe(false);
    expect(allAdded([{ name: "trail", reason: "" }], [])).toBe(false);
    expect(allAdded([], [])).toBe(true);
  });
});

it("says what the button adds", () => {
  expect([[], ["trail"], ["trail", "notes"]].map(addLabel)).toEqual(["Add projects", "Add trail", "Add 2 projects"]);
});
