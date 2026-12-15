import { GITHUB_APP_PATH, type GithubAppStart, type GithubAppStatus } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { postManifest } from "~/components/settings/githubApp.logic";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * A cloud server's GitHub App (Settings › Integrations › GitHub, docs/features/cortex.md#github). No event says that it
 * was connected or installed: GitHub sends the browser back to Settings, so the status is read when the page opens.
 */

const githubAppKey = [...queryKeys.integrations, "github-app"] as const;

export function useGithubAppStatus(enabled = true) {
  return useQuery({
    queryKey: githubAppKey,
    queryFn: ({ signal }) => api<GithubAppStatus>(GITHUB_APP_PATH, { signal }),
    enabled,
    refetchOnMount: "always",
    retry: false,
  });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

/** Makes the app on GitHub: the browser leaves for GitHub with the manifest, and comes back to Settings. */
export function useConnectGithub() {
  return useMutation({
    mutationFn: () => api<GithubAppStart>(`${GITHUB_APP_PATH}/start`, { method: "POST", body: {} }),
    onSuccess: (start) => postManifest(start, document),
    onError: failed("Couldn't connect GitHub"),
  });
}

/** Forgets the app on every board of this server. It stays on GitHub, where its owner deletes it. */
export function useDisconnectGithub() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(GITHUB_APP_PATH, { method: "DELETE" }),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.integrations }),
    onError: failed("Couldn't disconnect GitHub"),
  });
}
