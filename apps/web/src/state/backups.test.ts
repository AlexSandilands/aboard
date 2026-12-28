import type { BackupHistory } from "@repo/contracts";
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canRestore } from "~/components/settings/backup/restoreDialog.logic";
import { backupDiffQuery, backupHistoryQuery } from "./backups";
import { readNow } from "./boardFiles";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

let client: QueryClient;
beforeEach(() => {
  api.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
});

const page = (more: boolean, ...shas: string[]): BackupHistory => ({
  commits: shas.map((commit) => ({
    commit,
    shortCommit: commit,
    committedAt: "2026-12-24T14:05:40.000Z",
    subject: "",
  })),
  more,
});

describe("the backups to choose from", () => {
  const open = () => {
    const read = new InfiniteQueryObserver(client, backupHistoryQuery("home"));
    const close = read.subscribe(() => {});
    const shas = () => read.getCurrentResult().data?.map(({ commit }) => commit);
    return { read, shas, close };
  };

  it("are read again when the window opens again, after a backup that ran by itself", async () => {
    api.mockResolvedValueOnce(page(false, "a"));
    const first = open();
    await vi.waitFor(() => expect(first.shas()).toEqual(["a"]));
    first.close();
    // Its cache goes with the window.
    await vi.waitFor(() => expect(client.getQueryCache().getAll()).toEqual([]));

    api.mockResolvedValueOnce(page(false, "b", "a"));
    const second = open();
    expect(second.shas()).toBeUndefined();
    await vi.waitFor(() => expect(second.shas()).toEqual(["b", "a"]));
    second.close();
  });

  it("go on with earlier ones, from the last one of the page before", async () => {
    api.mockResolvedValueOnce(page(true, "d", "c")).mockResolvedValueOnce(page(false, "b", "a"));
    const { read, shas, close } = open();
    await vi.waitFor(() => expect(read.getCurrentResult().hasNextPage).toBe(true));
    await read.fetchNextPage();
    expect(shas()).toEqual(["d", "c", "b", "a"]);
    expect(read.getCurrentResult().hasNextPage).toBe(false);
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      "/api/backup/history?folder=home",
      "/api/backup/history?folder=home&before=c",
    ]);
    close();
  });
});

describe("comparing a backup with its board", () => {
  it("holds the whole board back until it is done, and after it failed until it worked", async () => {
    const read = new QueryObserver(client, backupDiffQuery("home", "a", true));
    const allowed = () => canRestore("board", { here: true, compared: readNow(read.getCurrentResult()), picked: 0 });
    api.mockRejectedValueOnce(new Error("offline"));
    const close = read.subscribe(() => {});
    expect(allowed()).toBe(false);
    await vi.waitFor(() => expect(read.getCurrentResult().error).toBeTruthy());
    expect(allowed()).toBe(false);
    api.mockResolvedValueOnce({ commit: "a", tasks: [] });
    const again = read.refetch();
    expect(allowed()).toBe(false);
    await again;
    expect(allowed()).toBe(true);
    // Another backup's answer isn't this one's.
    api.mockReturnValueOnce(new Promise(() => {}));
    read.setOptions(backupDiffQuery("home", "b", true));
    expect(allowed()).toBe(false);
    close();
  });
});
