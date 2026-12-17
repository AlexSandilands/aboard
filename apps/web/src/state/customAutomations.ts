import {
  customAutomationKey,
  type ApplyAutomationDraftInput,
  type AutomationBundle,
  type AutomationDraft,
  type AutomationRequest,
  type CreateCustomAutomationInput,
  type CustomAutomation,
  type ImportAutomationInput,
  type ImportedAutomation,
  type TestScriptInput,
  type TestScriptResult,
  type UpdateCustomAutomationInput,
} from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { toastManager } from "~/components/ui/toast";
import { queryKeys } from "./queries";

/*
 * Custom Sail automations. Every change publishes `sail.changed`, and useBoardEvents refetches this query
 * and the catalogue on it, so the mutations here don't touch the cache.
 */

const enc = encodeURIComponent;

export function useCustomAutomations() {
  return useQuery({
    queryKey: queryKeys.customAutomations,
    queryFn: ({ signal }) => api<CustomAutomation[]>("/api/sail/custom", { signal }),
    staleTime: 0,
  });
}

function useCustomMutation<TVars, TResult>(fn: (vars: TVars) => Promise<TResult>) {
  return useMutation({
    mutationFn: fn,
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: "Something went wrong",
        description: error instanceof Error ? error.message : String(error),
      }),
  });
}

export const useCreateCustomAutomation = () =>
  useCustomMutation((input: CreateCustomAutomationInput) => api<CustomAutomation>("/api/sail/custom", { body: input }));

/**
 * "Save and turn on" for one just saved in Preview: On where it was made to start, the board for everywhere or each of
 * its projects for Only in…, one write after another as Where it runs sends them.
 */
export const useTurnOnCustomAutomation = () =>
  useCustomMutation(async ({ id, projectIds }: { id: string; projectIds: readonly string[] }) => {
    const key = enc(customAutomationKey(id));
    const paths = projectIds.length > 0 ? projectIds.map((p) => `projects/${enc(p)}`) : ["board"];
    for (const path of paths) await api(`/api/sail/${path}/${key}`, { method: "PUT", body: { mode: "on" } });
  });

export const useUpdateCustomAutomation = () =>
  useCustomMutation(({ id, ...input }: UpdateCustomAutomationInput & { id: string }) =>
    api<CustomAutomation>(`/api/sail/custom/${enc(id)}`, { method: "PATCH", body: input }),
  );

export const useImportCustomAutomation = () =>
  useCustomMutation((input: ImportAutomationInput) =>
    api<ImportedAutomation>("/api/sail/custom/import", { body: input }),
  );

/**
 * The file for an automation: what it shares, without its projects and the tools filling its slots. A skill the board
 * doesn't hold is read from `machineId`, when given.
 */
export const useExportCustomAutomation = () =>
  useCustomMutation(({ id, machineId }: { id: string; machineId?: string | null }) =>
    api<AutomationBundle>(`/api/sail/custom/${enc(id)}/export${machineId ? `?machineId=${enc(machineId)}` : ""}`),
  );

export const useDeleteCustomAutomation = () =>
  useCustomMutation((id: string) => api<void>(`/api/sail/custom/${enc(id)}`, { method: "DELETE" }));

/** One draft; an error once it was imported, dismissed or expired. */
export function useAutomationDraft(id: string | undefined) {
  return useQuery({
    queryKey: [...queryKeys.automationDrafts, id],
    queryFn: ({ signal }) => api<AutomationDraft>(`/api/sail/drafts/${enc(id ?? "")}`, { signal }),
    enabled: Boolean(id),
    staleTime: 0,
    retry: false,
  });
}

/** Applies a draft that replaces a custom automation: it changes in place, keeping its id and history. */
export const useApplyAutomationDraft = () =>
  useCustomMutation(({ id, ...input }: ApplyAutomationDraftInput & { id: string }) =>
    api<ImportedAutomation>(`/api/sail/drafts/${enc(id)}/apply`, { body: input }),
  );

export const useDismissAutomationDraft = () =>
  useCustomMutation((id: string) => api<void>(`/api/sail/drafts/${enc(id)}`, { method: "DELETE" }));

/** What waits for the owner's yes on an automation; null when nothing does. */
export function useAutomationRequest(id: string) {
  return useQuery({
    queryKey: [...queryKeys.customAutomations, id, "request"],
    queryFn: ({ signal }) => api<AutomationRequest | null>(`/api/sail/custom/${enc(id)}/request`, { signal }),
    staleTime: 0,
    retry: false,
  });
}

/** The owner's yes to the version they read: the server refuses it when that has changed since. */
export const useApproveAutomation = () =>
  useCustomMutation(({ id, version }: { id: string; version: string }) =>
    api<CustomAutomation>(`/api/sail/custom/${enc(id)}/approve`, { body: { version } }),
  );

/** Takes a proposed change away, or an automation that never got a yes with it. */
export const useDismissAutomationRequest = () =>
  useCustomMutation((id: string) => api<void>(`/api/sail/custom/${enc(id)}/request`, { method: "DELETE" }));

/**
 * Runs a draft script once, for real (it can act): the result is shown where it was asked for, so a failure is
 * the panel's to show, not a toast.
 */
export const useTestScript = () =>
  useMutation({
    mutationFn: (input: TestScriptInput) => api<TestScriptResult>("/api/sail/custom/test-script", { body: input }),
  });
