import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { canRestore } from "~/components/settings/backup/restoreDialog.logic";
import { backupDiffQuery } from "./backups";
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
