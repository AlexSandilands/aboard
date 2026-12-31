import { describe, expect, it } from "vitest";
import {
  isOfRepository,
  mayBeHostAlias,
  originAddressOf,
  withoutLogin,
  withoutLogins,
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

describe("a login in a repository's URL", () => {
  it.each([
    ["https://me:t0ken@github.com/acme/app.git", "https://github.com/acme/app.git"],
    ["https://t0ken@github.com/acme/app", "https://github.com/acme/app"],
    ["https://me:t0k@en@github.com/acme/app", "https://github.com/acme/app"],
    ["ssh://me:t0ken@forge.example.com:22/team/app", "ssh://forge.example.com:22/team/app"],
    ["me:t0ken@github.com:acme/app.git", "github.com:acme/app.git"],
    ["me:t0ken@github.com/acme/app", "github.com/acme/app"],
  ])("is taken out of %s, which names the same one", (given, clean) => {
    expect(withoutLogin(given)).toBe(clean);
    expect(repositoryAddressOf(clean)).toMatch(/^(?:github\.com\/acme|forge\.example\.com\/team)\/app$/);
  });

  it.each(["git@github.com:acme/app.git", "github.com/acme/app", "My project", "b2f0c6de-1b2c-4d5e-8f90-123456789abc"])(
    "is not looked for in %s",
    (given) => expect(withoutLogin(given)).toBe(given),
  );

  it("is taken out of a text, whose other words stay", () => {
    expect(withoutLogins('Clone "https://me:t0ken@host.test/a/b" or ask a@b.test, see https://host.test/c')).toBe(
      'Clone "https://host.test/a/b" or ask a@b.test, see https://host.test/c',
    );
  });
});

describe("originAddressOf", () => {
  it.each([
    ["git@github.com:Acme/App.git"],
    ["https://github.com/acme/app"],
    ["ssh://git@ssh.github.com:443/acme/app.git"],
    ["github.com:acme/app.git"],
    [" https://github.com/acme/app.git\n"],
    // A password with an `@` in it, as git takes it.
    ["https://me:pass@word@github.com/acme/app.git"],
    ["https://me:p@ss@w@rd@github.com:443/acme/app"],
    ["ssh://me:pass@word@github.com/acme/app.git"],
    ["me:pass@word@github.com:acme/app.git"],
  ])("reads %s as the address it is", (origin) => {
    expect(originAddressOf(origin)).toBe("github.com/acme/app");
  });

  it.each([
    ["forge:team/app.git", "forge/team/app"],
    ["github-work:Acme/App.git", "github-work/acme/app"],
    ["git_lab:group/sub/app", "git_lab/group/sub/app"],
    // Not a port: in this form git takes what follows the colon for the path.
    ["forge.example.com:8443/team/app", "forge.example.com/8443/team/app"],
  ])("reads %s, git's short form with no user, as it reads it with one", (origin, address) => {
    expect(originAddressOf(origin)).toBe(address);
    expect(originAddressOf(`git@${origin}`)).toBe(address);
  });

  it("reads back an address written as a URL, whatever its host", () => {
    expect(originAddressOf(repositoryUrl("forge/team/app"))).toBe("forge/team/app");
  });

  // Git takes these for folders beside the checkout, which `repositoryAddressOf` can't know of a value typed in.
  it.each(["mirror.example/team/app.git", "github.com/acme/app"])("takes %s for no address, as git does", (origin) => {
    expect(repositoryAddressOf(origin)).not.toBeNull();
    expect(originAddressOf(origin)).toBeNull();
  });

  it.each([
    "/srv/git/app.git",
    "../app",
    "file:///srv/git/app.git",
    "",
    // A colon after a slash is part of a path, one letter before it is a Windows drive, and two are another transport's.
    "./forge:team/app.git",
    "sub/forge:team/app.git",
    "C:/code/app",
    "c:code/app",
    "hg::team/app",
    "forge:/srv/git/app.git",
    "forge:app.git",
  ])("refuses %s", (origin) => {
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

describe("isOfRepository", () => {
  const ref = { host: "github.com", repo: "Acme/App" };
  it.each([
    ["github.com/acme/app", true],
    ["github.com/acme/other", false],
    ["git.example.com/acme/app", false],
    // Cloned by a name in ~/.ssh/config: the owner and name are all there is to go by.
    ["github.com-work/acme/app", true],
    ["github-work/acme/other", false],
  ])("tells whether a pull request is of %s", (address, same) => {
    expect(isOfRepository(ref, address)).toBe(same);
  });
});
