import { describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import type { GitResult, RunGit } from "./backup.ts";
import { createRepositoryAddresses } from "./repositoryAddresses.ts";

const origin = (url: string): GitResult => ({ code: 0, stdout: `${url}\n`, stderr: "" });
const NO_ORIGIN: GitResult = { code: 2, stdout: "", stderr: "error: No such remote 'origin'" };

function setup(remotes: Record<string, string>) {
  const { services, bus } = createTestHarness();
  const runGit = vi.fn<RunGit>((_args, cwd) => Promise.resolve(remotes[cwd] ? origin(remotes[cwd]) : NO_ORIGIN));
  const addresses = createRepositoryAddresses({ services: () => services, bus, runGit });
  const addressOf = async (id: string) => {
    await addresses.idle();
    return services.projects.get(id).repository;
  };
  return { services, bus, runGit, addresses, addressOf };
}

describe("repository addresses", () => {
  it("reads the origin of the projects there at the start and of those added later", async () => {
    const t = setup({ "/code/app": "git@github.com:Acme/App.git", "/code/api": "https://token@github.com/acme/api" });
    const app = t.services.projects.create({ workspaceRoot: "/code/app" });
    t.addresses.start();
    expect(await t.addressOf(app.id)).toBe("github.com/acme/app");
    const api = t.services.projects.create({ workspaceRoot: "/code/api" });
    expect(await t.addressOf(api.id)).toBe("github.com/acme/api");
  });

  it("never replaces an address, and reads it again when the folder moves or it is cleared", async () => {
    const t = setup({ "/code/app": "git@github.com:acme/app.git", "/code/fork": "git@github.com:me/app.git" });
    const { id } = t.services.projects.create({ workspaceRoot: "/code/app", repository: "gitlab.com/acme/app" });
    t.addresses.start();
    expect(await t.addressOf(id)).toBe("gitlab.com/acme/app");
    expect(t.runGit).not.toHaveBeenCalled();

    t.services.projects.update(id, { repository: null });
    expect(await t.addressOf(id)).toBe("github.com/acme/app");
    t.services.projects.update(id, { workspaceRoot: "/code/fork" });
    expect(await t.addressOf(id)).toBe("github.com/me/app");
  });

  it("asks a folder with no remote once, until the board is restored", async () => {
    const t = setup({});
    const { id } = t.services.projects.create({ workspaceRoot: "/code/app" });
    t.addresses.start();
    expect(await t.addressOf(id)).toBeNull();
    t.services.projects.update(id, { title: "Renamed" });
    expect(await t.addressOf(id)).toBeNull();
    expect(t.runGit).toHaveBeenCalledTimes(1);
    t.bus.publish({ type: "board.reset" });
    await t.addresses.idle();
    expect(t.runGit).toHaveBeenCalledTimes(2);
  });

  it("drops an answer that comes after the project moved, or after it stopped", async () => {
    const t = setup({});
    const answers: Array<(result: GitResult) => void> = [];
    t.runGit.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const { id } = t.services.projects.create({ workspaceRoot: "/code/app" });
    t.addresses.start();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    t.services.projects.update(id, { workspaceRoot: "/code/other" });
    answers[0]!(origin("git@github.com:acme/app.git"));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(t.services.projects.get(id).repository).toBeNull();
    t.addresses.stop();
    answers[1]!(origin("git@github.com:acme/other.git"));
    expect(await t.addressOf(id)).toBeNull();
  });
});
