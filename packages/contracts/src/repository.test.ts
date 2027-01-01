import { describe, expect, it } from "vitest";
import { isOfRepository, withoutLogin, withoutLogins, repositoryAddressOf } from "./repository.ts";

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

  it("is taken out of a text, whose other words stay", () => {
    expect(withoutLogins('Clone "https://me:t0ken@host.test/a/b" or ask a@b.test, see https://host.test/c')).toBe(
      'Clone "https://host.test/a/b" or ask a@b.test, see https://host.test/c',
    );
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
