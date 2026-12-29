import type { DefaultOptions } from "@tanstack/react-query";

/** How the page reads and writes unless a query or mutation says otherwise. */
export const queryDefaults: DefaultOptions = {
  queries: {
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: 1,
    // A server on this computer answers without a network, so whether it can be reached isn't the browser's to say
    // (docs/features/live-sync.md#offline).
    networkMode: "always",
    // Off by default in that mode. What failed while the network was gone is read again.
    refetchOnReconnect: true,
  },
  // Sent or refused at once. By default an edit made without a network waits and is sent when it returns, by which time
  // it may overwrite someone else's.
  mutations: { networkMode: "always" },
};
