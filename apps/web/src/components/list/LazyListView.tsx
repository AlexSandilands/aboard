import type { BoardSnapshot } from "@repo/contracts";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { LoadFailed } from "~/components/layout/LoadFailed";
import { loadable } from "~/lib/loadable.logic";
import { ListSkeleton } from "./ListSkeleton";

/** The list is a script of its own, which a computer that never opens it doesn't run. */
const listScript = loadable(() => import("./ListView"));

/** Fetches the list's script ahead of its first use. */
export const preloadListView = (): void => void listScript.load();

/**
 * The list, once its script is there. Not `React.lazy`, which remembers a failed load for good and hands it to the page's
 * error screen: the list is what a phone starts with, on whatever connection it has. The top bar, and with it the way to
 * the board, stays either way.
 */
export function LazyListView(props: { board: BoardSnapshot; projectFilter: ReadonlyArray<string> }) {
  const [script, setScript] = useState(() => listScript.script);
  const [state, setState] = useState<"loading" | "failed" | "retrying">("loading");
  const settle = useEffectEvent(() => {
    setScript(listScript.script);
    setState("failed");
  });
  useEffect(() => {
    if (!script && state !== "failed") void Promise.resolve(listScript.load()).then(settle);
  }, [script, state]);
  // Try again goes once the list is there, and the focus with it: on to the open tab, or a phone's first result.
  const retried = useRef(false);
  useLayoutEffect(() => {
    if (!script || !retried.current || document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>("[id^=list-tab-][aria-selected=true], [data-row-title]")?.focus();
  }, [script]);
  if (script) return <script.default {...props} />;
  if (state === "loading") return <ListSkeleton />;
  const retry = () => {
    retried.current = true;
    setState("retrying");
  };
  return <LoadFailed title="Couldn't load the list" retrying={state === "retrying"} onRetry={retry} />;
}
