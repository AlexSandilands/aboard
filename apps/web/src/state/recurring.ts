import { type CreateRecurringRuleInput, type RecurringRuleView, type UpdateRecurringRuleInput } from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { toastManager } from "~/components/ui/toast";
import { changeItem, shownIn } from "./optimistic";
import { queryKeys } from "./queries";
import { useAtOnce } from "./useAtOnce";

/*
 * Recurring-task rules. Every change to one publishes `sail.changed`, and useBoardEvents refetches these
 * queries on it (so a rule created by a run, or edited in another window, shows up), which is why the mutations
 * here don't touch the cache, but for a rule's switch, which moves at once.
 */

const enc = encodeURIComponent;

/** A project's rules, with when each is next due. */
export function useRecurringRules(projectId: string) {
  return useQuery({
    queryKey: queryKeys.recurringRules(projectId),
    queryFn: ({ signal }) => api<RecurringRuleView[]>(`/api/projects/${enc(projectId)}/recurring`, { signal }),
    staleTime: 0,
  });
}

function useRecurringMutation<TVars, TResult>(fn: (vars: TVars) => Promise<TResult>) {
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

export const useCreateRecurringRule = (projectId: string) =>
  useRecurringMutation((input: CreateRecurringRuleInput) =>
    api<RecurringRuleView>(`/api/projects/${enc(projectId)}/recurring`, { body: input }),
  );

export const useUpdateRecurringRule = () =>
  useRecurringMutation(({ id, ...input }: UpdateRecurringRuleInput & { id: string }) =>
    api<RecurringRuleView>(`/api/recurring/${enc(id)}`, { method: "PATCH", body: input }),
  );

/** Pauses a rule or runs it again: its switch. */
export const useSwitchRecurringRule = (projectId: string) =>
  useAtOnce<{ id: string; enabled: boolean }, RecurringRuleView>("Couldn't switch the rule", () => ({
    save: ({ id, enabled }) => api(`/api/recurring/${enc(id)}`, { method: "PATCH", body: { enabled } }),
    shows: ({ id, enabled }) => [
      shownIn<RecurringRuleView[]>(queryKeys.recurringRules(projectId), (rules) =>
        changeItem(rules, id, (rule) => ({ ...rule, enabled })),
      ),
    ],
    order: ({ id }) => `rule:${id}`,
  }));

export const useDeleteRecurringRule = () =>
  useRecurringMutation((id: string) => api<void>(`/api/recurring/${enc(id)}`, { method: "DELETE" }));
