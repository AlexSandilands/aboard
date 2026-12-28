import { SETUP_PATH, type SetupStatus } from "@repo/contracts";
import { useQuery } from "@tanstack/react-query";
import { api } from "~/lib/api";
import { useCanManage } from "./queries";
import { queryKeys } from "./queryKeys";

/**
 * What of the setup guide is there already (docs/features/setup-guide.md), on a device that can manage Cortex; undefined
 * anywhere else. No event says that `gh` was signed in, which happens at a terminal, or that a new backup came, so
 * coming back to the window reads it again. The server answers from what it holds.
 */
export function useSetupStatus(): SetupStatus | undefined {
  const manages = useCanManage() === true;
  const { data } = useQuery({
    queryKey: queryKeys.setup,
    queryFn: ({ signal }) => api<SetupStatus>(SETUP_PATH, { signal }),
    enabled: manages,
    refetchOnWindowFocus: "always",
  });
  return manages ? data : undefined;
}
