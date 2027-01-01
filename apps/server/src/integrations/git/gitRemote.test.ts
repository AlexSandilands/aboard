import { describe, expect, it } from "vitest";
import { repoWebUrl } from "./gitRemote.ts";

describe("repoWebUrl", () => {
  it("gives the web address without credentials, and nothing for a local path", () => {
    expect(repoWebUrl("git@github.com:acme/app.git\n")).toBe("https://github.com/acme/app");
    expect(repoWebUrl("https://user:secret@github.com/acme/app.git")).toBe("https://github.com/acme/app");
    expect(repoWebUrl("/srv/git/app.git")).toBe("");
  });
});
