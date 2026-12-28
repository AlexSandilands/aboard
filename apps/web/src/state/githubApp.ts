import { GITHUB_APP_PATH, type GithubStatus } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * How the server reaches GitHub (Settings › Source control & issues › GitHub, docs/features/cortex.md#github). No event says that
 * its app was connected or installed, or that `gh` was signed in: GitHub sends the browser back to Settings, so the
 * status is read when the page opens. From the desktop app that is another window, and `gh` signs in at a terminal, so it
 * is read again each time the user comes back to this one.
 */

const githubAppKey = [...queryKeys.integrations, "github-app"] as const;

export function useGithubStatus(enabled = true) {
  return useQuery({
    queryKey: githubAppKey,
    queryFn: async ({ signal, client }) => {
      const status = await api<GithubStatus>(GITHUB_APP_PATH, { signal });
      // The server looked at `gh` for this: what is set up goes by what it saw, and may have been read just before.
      void client.invalidateQueries({ queryKey: queryKeys.setup });
      return status;
    },
    enabled,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    retry: false,
  });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

/** Forgets the app on every board of this server. It stays on GitHub, where its owner deletes it. */
export function useDisconnectGithub() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(GITHUB_APP_PATH, { method: "DELETE" }),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: queryKeys.setup });
      return client.invalidateQueries({ queryKey: queryKeys.integrations });
    },
    onError: failed("Couldn't disconnect GitHub"),
  });
}
