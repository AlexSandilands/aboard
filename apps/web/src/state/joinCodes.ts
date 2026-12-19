import { JOIN_CODES_PATH, type JoinCodeStatus, type NewJoinCode } from "@repo/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { cancelIfClosed } from "~/lib/request.logic";
import { ApiError, api } from "~/lib/api";
import { queryKeys } from "./queries";

/** How often the code is asked after while a machine may use it. Its joining also refetches it, with the Fleet. */
const FOLLOW_MS = 2_000;

const codePath = (id: string) => `${JOIN_CODES_PATH}/${encodeURIComponent(id)}`;

export interface JoinCode {
  /** The code as the board gave it, this once; null before one is made. */
  code: NewJoinCode | null;
  /** What became of it; null until first read. */
  status: JoinCodeStatus | null;
  /** The board doesn't know the code any more: it was restarted. */
  gone: boolean;
  making: boolean;
  error: Error | null;
  /** Makes a code, which cancels the last. Call it from a click, never an effect. */
  make: () => void;
  /** Forgets the code, and cancels it when nobody has used it. */
  close: () => void;
}

/** One code to join the board with (docs/features/fleet.md#joining-with-a-code): making it and following it. */
export function useJoinCode(): JoinCode {
  // Which opening of the window a code is for: one made for a window closed since is cancelled as it arrives.
  const opening = useRef(0);
  const make = useMutation({
    mutationFn: () => {
      const asked = opening.current;
      return cancelIfClosed(
        api<NewJoinCode>(JOIN_CODES_PATH, { method: "POST" }),
        () => opening.current === asked,
        (id) => api<void>(codePath(id), { method: "DELETE" }),
      );
    },
  });
  const cancel = useMutation({
    // One that can't be cancelled runs out by itself.
    mutationFn: (id: string) => api<void>(codePath(id), { method: "DELETE" }),
  });
  const id = make.data?.id ?? null;
  const status = useQuery({
    queryKey: [...queryKeys.fleet, "join-code", id],
    queryFn: ({ signal }) => api<JoinCodeStatus>(codePath(id ?? ""), { signal }),
    enabled: id !== null,
    retry: false,
    refetchInterval: ({ state }) =>
      isGone(state.error) || (state.data && state.data.state !== "waiting" && state.data.state !== "taken")
        ? false
        : FOLLOW_MS,
  });
  return {
    code: make.data ?? null,
    status: status.data ?? null,
    gone: isGone(status.error),
    making: make.isPending,
    error: make.error,
    make: () => make.mutate(),
    close: () => {
      opening.current += 1;
      if (id && (!status.data || status.data.state === "waiting") && !isGone(status.error)) cancel.mutate(id);
      make.reset();
    },
  };
}

const isGone = (error: unknown): boolean => error instanceof ApiError && error.code === "NOT_FOUND";
