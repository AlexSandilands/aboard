import { PASSKEYS_PATH, type PasskeyList } from "@repo/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { ApiError, api } from "~/lib/api";
import { devicesKey } from "./devices";

/*
 * The owner's passkeys, on a cloud server that signs in with them (Settings › Integrations › Devices). They are added on
 * the server's own passkey page, which the browser comes back from, so the list is read again whenever the page opens.
 */

export const passkeysKey = [...devicesKey, "passkeys"] as const;

const passkeyPath = (id: string) => `${PASSKEYS_PATH}/${encodeURIComponent(id)}`;

export function usePasskeys(enabled: boolean) {
  return useQuery({
    queryKey: passkeysKey,
    queryFn: ({ signal }) => api<PasskeyList>(PASSKEYS_PATH, { signal }),
    enabled,
    refetchOnMount: "always",
  });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

/** One that is gone already (revoked in another browser) is what the user sees next, not something that went wrong. */
async function changePasskey(id: string, init: { method: "PATCH" | "DELETE"; body?: unknown }): Promise<void> {
  try {
    await api<unknown>(passkeyPath(id), init);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "NOT_FOUND") throw error;
  }
}

export function useRenamePasskey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => changePasskey(id, { method: "PATCH", body: { name } }),
    onSettled: () => client.invalidateQueries({ queryKey: passkeysKey }),
    onError: failed("Couldn't rename the passkey"),
  });
}

export function useRevokePasskey() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => changePasskey(id, { method: "DELETE" }),
    onSettled: () => client.invalidateQueries({ queryKey: passkeysKey }),
    onError: failed("Couldn't revoke the passkey"),
  });
}
