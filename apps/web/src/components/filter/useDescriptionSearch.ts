import { searchWords } from "@repo/contracts";
import { createContext, use, useMemo } from "react";
import { useBoardFilters } from "~/components/board/boardNavigation";
import { useDebouncedValue } from "~/hooks/useDebouncedValue";
import { useDescriptionHits } from "~/state/queries";
import {
  descriptionSearch,
  LOOK_AFTER_MS,
  searchedInDescriptions,
  type DescriptionSearch,
} from "./descriptionSearch.logic";

/** Given by the page to all that is on it. */
export const DescriptionSearchContext = createContext<DescriptionSearch>({ found: undefined, looking: false });

/** What the board's search finds by description, from the one `useAskDescriptions` of the page. */
export const useDescriptionSearch = (): DescriptionSearch => use(DescriptionSearchContext);

/**
 * Asks the server once the typing pauses. Only the page itself does, and shares the answer: what comes and goes on it
 * would start with a pause of its own and ask at once, with every letter.
 */
export function useAskDescriptions(): DescriptionSearch {
  const { text, archived } = useBoardFilters();
  const words = searchedInDescriptions(searchWords(text));
  const asked = useDebouncedValue(words, LOOK_AFTER_MS);
  const { data, isPending } = useDescriptionHits(asked, archived);
  return useMemo(() => descriptionSearch(words, asked, data, isPending), [words, asked, data, isPending]);
}
