import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { toastManager } from "~/components/ui/toast";
import { type AtOnce, atOnceOptions } from "./optimistic";

/** What an error says, for the line under a toast's title. */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A mutation that shows its change at once and goes back if it fails, saying `title` and why
 * (docs/features/live-sync.md#showing-a-change-at-once). For a switch, a choice or a number; what starts, sends or
 * deletes something, or is often refused, shows that it is busy instead. `title` null leaves the message to the caller.
 */
export function useAtOnce<Vars, Result>(
  title: string | null,
  write: (client: QueryClient) => Omit<AtOnce<Vars, Result>, "failed">,
) {
  const client = useQueryClient();
  return useMutation(
    atOnceOptions<Vars, Result>(client, {
      ...write(client),
      failed: (error) => {
        if (title !== null) toastManager.add({ type: "error", title, description: reasonOf(error) });
      },
    }),
  );
}
