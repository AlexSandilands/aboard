import { describe, expect, it } from "vitest";
import {
  mayBeHostAlias,
  originAddressOf,
  remoteRepo,
  repositoryAddressOf,
  repositoryName,
  repositoryUrl,
} from "./repository.ts";

describe("remoteRepo", () => {
  it("reads the host and repository of the URL forms git remotes use", () => {
    const want = { host: "github.com", repo: "acme/app" };
    expect(remoteRepo("https://github.com/acme/app.git")).toEqual(want);
    expect(remoteRepo("https://user:token@GitHub.com/Acme/App/")).toEqual(want);
    expect(remoteRepo("git@github.com:acme/app.git")).toEqual(want);
    expect(remoteRepo("ssh://git@github.com:22/acme/app")).toEqual(want);
    expect(remoteRepo("https://github.example.io/acme/app")).toEqual({ host: "github.example.io", repo: "acme/app" });
    // A local path names no repository to compare with.
    expect(remoteRepo(String.raw`C:\Users\me\origin.git`)).toBeNull();
    expect(remoteRepo("/srv/git/app.git")).toBeNull();
  });
});

describe("repositoryAddressOf", () => {
  it.each([
    ["git@github.com:Acme/App.git"],
    ["https://github.com/acme/app"],
    ["https://github.com/acme/app.git"],
    ["https://token@github.com/acme/app/"],
    ["ssh://git@github.com:22/acme/app.git"],
    ["github.com/acme/app"],
    [" GitHub.com/Acme/App.git "],
    // A page of the repository, as copied from a browser.
    ["https://github.com/acme/app/pull/12"],
    ["https://www.github.com/acme/app"],
    ["ssh://git@ssh.github.com:443/acme/app.git"],
    ["github.com:acme/app.git"],
  ])("reads %s as one address", (value) => {
    expect(repositoryAddressOf(value)).toBe("github.com/acme/app");
  });

  it("keeps nested groups, and a host with no dot when the form says it is a remote", () => {
    expect(repositoryAddressOf("https://gitlab.com/group/sub/app")).toBe("gitlab.com/group/sub/app");
    expect(repositoryAddressOf("https://gitlab.com/group/sub/app/-/merge_requests/3")).toBe("gitlab.com/group/sub/app");
    expect(repositoryAddressOf("forge.example.com:8443/team/app")).toBe("forge.example.com/team/app");
    expect(repositoryAddressOf("git@forge:team/app.git")).toBe("forge/team/app");
    // Such an address is read back only as a URL: by itself it may be a path.
    expect(repositoryAddressOf("forge/team/app")).toBeNull();
    for (const address of ["forge/team/app", "github.com/acme/app", "gitlab.com/group/sub/app"]) {
      expect(repositoryAddressOf(repositoryUrl(address))).toBe(address);
    }
  });

  it.each([
    ["/home/u/code/app"],
    ["C:\\code\\app"],
    ["C:/code/app"],
    ["../code/app"],
    ["code/app/src"],
    ["file:///srv/git/app.git"],
    ["github.com/acme"],
    ["github.com"],
    ["https://github.com/acme/app?tab=readme"],
    ["https://gitlab.com/group//app"],
    ["https://gitlab.com/../app"],
    ["acme app"],
    [""],
  ])("refuses %s", (value) => {
    expect(repositoryAddressOf(value)).toBeNull();
  });
});

describe("originAddressOf", () => {
  it.each([
    ["git@github.com:Acme/App.git"],
    ["https://github.com/acme/app"],
    ["ssh://git@ssh.github.com:443/acme/app.git"],
    ["github.com:acme/app.git"],
    [" https://github.com/acme/app.git\n"],
  ])("reads %s as the address it is", (origin) => {
    expect(originAddressOf(origin)).toBe("github.com/acme/app");
  });

  it("reads back an address written as a URL, whatever its host", () => {
    expect(originAddressOf(repositoryUrl("forge/team/app"))).toBe("forge/team/app");
  });

  // Git takes these for folders beside the checkout, which `repositoryAddressOf` can't know of a value typed in.
  it.each(["mirror.example/team/app.git", "github.com/acme/app", "forge.example.com:8443/team/app"])(
    "takes %s for no address, as git does",
    (origin) => {
      expect(repositoryAddressOf(origin)).not.toBeNull();
      expect(originAddressOf(origin)).toBeNull();
    },
  );

  it.each(["/srv/git/app.git", "../app", "file:///srv/git/app.git", ""])("refuses %s", (origin) => {
    expect(originAddressOf(origin)).toBeNull();
  });
});

it("names a project after its repository", () => {
  expect(repositoryName("gitlab.com/group/sub/app")).toBe("app");
});

describe("mayBeHostAlias", () => {
  it.each(["git@github-work:acme/app.git", "git@github.com-work:acme/app.git", "git@forge:team/app.git"])(
    "doubts the host of %s",
    (origin) => {
      expect(mayBeHostAlias(repositoryAddressOf(origin)!)).toBe(true);
    },
  );

  it.each([
    "git@github.com:acme/app.git",
    "https://git.example.co.uk/team/app",
    "https://my-forge.example.com/team/app",
    "ssh://git@192.168.1.20:2222/team/app.git",
    "https://git.xn--p1ai/team/app",
  ])("takes the host of %s as it is", (origin) => {
    expect(mayBeHostAlias(repositoryAddressOf(origin)!)).toBe(false);
  });
});
