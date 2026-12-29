import { searchWords } from "@repo/contracts";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { useDebouncedValue } from "~/hooks/useDebouncedValue";
import { useDescriptionHits } from "~/state/queries";
import { LOOK_AFTER_MS, searchedInDescriptions } from "./descriptionSearch.logic";

/** What the board's search finds by description so far, by task id with the text around it. */
export interface DescriptionSearch {
  found: ReadonlyMap<string, string> | undefined;
  /** The server is still being asked, so there may be more. */
  looking: boolean;
}

/** Asks the server once the typing pauses. Every caller on the page shares one question. */
export function useDescriptionSearch(): DescriptionSearch {
  const { text, archived } = useBoardFilters();
  const words = searchedInDescriptions(searchWords(text));
  const asked = useDebouncedValue(words, LOOK_AFTER_MS);
  const { data, isPending } = useDescriptionHits(asked, archived);
  if (words === "") return { found: undefined, looking: false };
  if (words !== asked) return { found: undefined, looking: true };
  return { found: data, looking: isPending && data === undefined };
}
