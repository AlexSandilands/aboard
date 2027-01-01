import type { Project, UpdateSettingsInput } from "@repo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "~/state/queryKeys";
import { useSetProjectListed, useSidebarProjects } from "./useSidebarProjects";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const mutate = vi.hoisted(() => vi.fn<(input: UpdateSettingsInput) => void>());
vi.mock("~/state/mutations", () => ({ useUpdateSettings: () => ({ mutate }) }));

const projects = ["a", "b", "c"].map((id) => ({ id }) as Project);

function render(client: QueryClient) {
  let result: { listed: string[]; setListed: ReturnType<typeof useSetProjectListed> } | undefined;
  const Probe = () => {
    const { listed } = useSidebarProjects(projects);
    result = { listed: listed.map((p) => p.id), setListed: useSetProjectListed(projects) };
    return null;
  };
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Probe)));
  return result!;
}

describe("the sidebar's list of projects", () => {
  beforeEach(() => mutate.mockClear());

  it("builds a change on the saved list", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.settings, { unlistedProjects: ["a"] });
    const { listed, setListed } = render(client);
    expect(listed).toEqual(["b", "c"]);
    setListed("b", false);
    expect(mutate).toHaveBeenCalledExactlyOnceWith({ unlistedProjects: ["a", "b"] });
  });

  it("lists every project after a failed read, and writes nothing over the saved list", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    await client.prefetchQuery({ queryKey: queryKeys.settings, queryFn: () => Promise.reject(new Error("offline")) });
    const { listed, setListed } = render(client);
    expect(listed).toEqual(["a", "b", "c"]);
    setListed("b", false);
    expect(mutate).not.toHaveBeenCalled();
  });
});
