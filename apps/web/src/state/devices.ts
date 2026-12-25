import {
  DEVICES_PATH,
  MANAGE_ASK_PATH,
  SIGN_OUT_OTHERS_PATH,
  canManagePath,
  manageAskPath,
  type AddDeviceInput,
  type AddDeviceResult,
  type DeviceList,
  type ListedDevice,
  type ManageAsk,
  type SignOutOthersResult,
} from "@repo/contracts";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { isWaiting } from "~/components/settings/devices/devices.logic";
import { toastManager } from "~/components/ui/toast";
import { ApiError, api } from "~/lib/api";
import { queryKeys } from "./queries";

/*
 * Who may use the server (Settings › Sign-in & devices), and which devices can manage Cortex (ADR 0051). No event says
 * that a device was used, so the list is read again when the page opens, and while a new credential waits for its first
 * use. It is under the Fleet's key, as a machine going on or offline changes it too.
 */

const FOLLOW_MS = 3_000;

export const devicesKey = [...queryKeys.fleet, "devices"] as const;

const devicePath = (id: string) => `${DEVICES_PATH}/${encodeURIComponent(id)}`;

export function useDevices(enabled = true) {
  return useQuery({
    enabled,
    queryKey: devicesKey,
    queryFn: ({ signal }) => api<DeviceList>(DEVICES_PATH, { signal }),
    refetchOnMount: "always",
    refetchInterval: ({ state }) => (state.data?.devices.some(isWaiting) ? FOLLOW_MS : false),
  });
}

const failed = (title: string) => (error: unknown) =>
  toastManager.add({ type: "error", title, description: error instanceof Error ? error.message : String(error) });

const patchList = (client: QueryClient, change: (devices: ListedDevice[]) => ListedDevice[]): void => {
  client.setQueryData<DeviceList>(devicesKey, (list) => list && { ...list, devices: change(list.devices) });
};

/**
 * Changes one device. One that is gone already (revoked in another browser, or run out) is what the user sees next, not
 * something that went wrong.
 */
export async function changeDevice(
  client: QueryClient,
  id: string,
  init: { method: "PATCH" | "DELETE"; body?: unknown },
): Promise<void> {
  let gone = init.method === "DELETE";
  try {
    await api<unknown>(devicePath(id), init);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "NOT_FOUND") throw error;
    gone = true;
  }
  if (gone) patchList(client, (devices) => devices.filter((d) => d.id !== id));
  await client.invalidateQueries({ queryKey: devicesKey });
}

export function useRenameDevice() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      changeDevice(client, id, { method: "PATCH", body: { name } }),
    onError: failed("Couldn't rename the device"),
  });
}

export function useRevokeDevice() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => changeDevice(client, id, { method: "DELETE" }),
    onError: failed("Couldn't revoke the device"),
  });
}

/**
 * Shows the change at once. A write that fails puts back what was shown before it, itself: the list may not be readable
 * either, and would go on saying that a device lost a permission it still has.
 */
export async function setCanManage(
  client: QueryClient,
  { id, canManage }: { id: string; canManage: boolean },
): Promise<void> {
  await client.cancelQueries({ queryKey: devicesKey });
  const before = client.getQueryData<DeviceList>(devicesKey)?.devices.find((d) => d.id === id);
  const show = (shown: Pick<ListedDevice, "canManage" | "askedAt">) =>
    patchList(client, (devices) => devices.map((d) => (d.id === id ? { ...d, ...shown } : d)));
  show({ canManage, askedAt: null });
  try {
    await api<unknown>(canManagePath(id), { method: "PUT", body: { canManage } });
  } catch (error) {
    if (before) show({ canManage: before.canManage, askedAt: before.askedAt });
    throw error;
  }
}

/** The switch: whether a device can manage Cortex. */
export function useSetCanManage() {
  const client = useQueryClient();
  return useMutation({
    // One after another: a second change would else take the first one's unconfirmed value for what to put back.
    scope: { id: "can-manage" },
    mutationFn: (change: { id: string; canManage: boolean }) => setCanManage(client, change),
    onError: failed("Couldn't change who can manage Cortex"),
    // Not waited for, as the next change is held back until this one is done.
    onSettled: () => void settled(client),
  });
}

/** What an answer to an ask, or an ask, changes: who asks, and the list that shows it. */
const settled = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.session }),
    client.invalidateQueries({ queryKey: devicesKey }),
  ]);

/** Allow, or Not now: what a device that asks to manage Cortex is answered, by whichever of the others is first. */
export function useAnswerAsk() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ ask, allow }: { ask: Pick<ManageAsk, "id" | "name">; allow: boolean }) => {
      try {
        if (allow) await api<unknown>(canManagePath(ask.id), { method: "PUT", body: { canManage: true } });
        else await api<unknown>(manageAskPath(ask.id), { method: "DELETE" });
        return "answered" as const;
      } catch (error) {
        // It signed out, or was signed out, while its ask was on screen.
        if (error instanceof ApiError && error.code === "NOT_FOUND") return "gone" as const;
        throw error;
      }
    },
    onSuccess: (outcome, { ask, allow }) => {
      if (outcome === "gone") toastManager.add({ type: "info", title: `${ask.name} isn't signed in any more` });
      else if (allow) toastManager.add({ type: "success", title: `${ask.name} can manage Cortex` });
    },
    onError: failed("Couldn't answer it"),
    onSettled: () => settled(client),
  });
}

/** This device asks to manage Cortex, or takes that back. */
export function useAskToManage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (asking: boolean) => api<unknown>(MANAGE_ASK_PATH, { method: asking ? "POST" : "DELETE" }),
    onError: failed("Couldn't reach your other devices"),
    onSettled: () => settled(client),
  });
}

/** Signs out every browser but this one. */
export function useSignOutOthers() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<SignOutOthersResult>(SIGN_OUT_OTHERS_PATH, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: devicesKey }),
    onError: failed("Couldn't sign out the other browsers"),
  });
}

/**
 * Makes a credential and puts its device on the list. The credential itself goes to the caller alone: never through
 * the query client, which keeps what its queries and mutations returned.
 */
export async function makeCredential(client: QueryClient, input: AddDeviceInput): Promise<AddDeviceResult> {
  const made = await api<AddDeviceResult>(DEVICES_PATH, { method: "POST", body: input });
  // A read that set out before would come back without it, which looks like one that was revoked.
  await client.cancelQueries({ queryKey: devicesKey });
  patchList(client, (devices) => [
    ...devices,
    { ...made.device, machine: null, app: null, trust: null, askedAt: null, appOf: null },
  ]);
  void client.invalidateQueries({ queryKey: devicesKey });
  return made;
}

export interface NewCredential {
  /** The credential and its device, held by the window that asked for it and gone with it. */
  made: AddDeviceResult | null;
  making: boolean;
  error: Error | null;
  make: (input: AddDeviceInput) => void;
}

export function useNewCredential(): NewCredential {
  const client = useQueryClient();
  const [state, setState] = useState<Omit<NewCredential, "make">>({ made: null, making: false, error: null });
  return {
    ...state,
    make: (input) => {
      if (state.making) return;
      setState({ made: null, making: true, error: null });
      makeCredential(client, input).then(
        (made) => setState({ made, making: false, error: null }),
        (error: unknown) =>
          setState({ made: null, making: false, error: error instanceof Error ? error : new Error(String(error)) }),
      );
    },
  };
}
