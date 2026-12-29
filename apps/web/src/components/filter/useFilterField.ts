import { closeQuote, type FilterKey, type SavedView } from "@repo/contracts";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  useApplyFilterParams,
  useBoardFilters,
  useChangeFilterTerms,
  useProjectFilter,
  useResetFilters,
} from "~/components/board/boardNavigation";
import {
  addTerm,
  filterTerms,
  inOrderSeen,
  joinText,
  lastWord,
  splitText,
  takeTerms,
  termId,
  termText,
  toggleValue,
  wordsWhileTyping,
  type FilterNames,
  type FilterTerm,
  type Mistake,
} from "./filterTerms.logic";
import { useFilterNames } from "./useFilterNames";

const NO_NAMES: FilterNames = { labels: [], epics: [], projects: [] };

/** The filter field: the board's filters as chips, and what is typed after them. */
export interface FilterField {
  names: FilterNames;
  terms: ReadonlyArray<FilterTerm>;
  mistakes: ReadonlyArray<Mistake>;
  /** What the input holds: the words to search for and the one being typed. */
  draft: string;
  type: (value: string) => void;
  /** Puts a filter in the place of the word being typed. */
  pick: (term: FilterTerm) => void;
  /** Puts text in the place of the word being typed, to type on after it. */
  typeInstead: (text: string) => void;
  /** Puts a filter written as text in the place of the word being typed, and finishes it. */
  finishWith: (text: string) => void;
  toggle: (key: FilterKey, value: string, not?: boolean) => void;
  remove: (term: FilterTerm) => void;
  removeMistake: (mistake: Mistake, instead?: FilterTerm) => void;
  /** Makes a chip text again, at the end of the input. */
  edit: (token: FilterTerm | Mistake) => void;
  /** Applies the word being typed, as closing the field does. */
  finish: () => void;
  apply: (view: SavedView) => void;
  reset: () => void;
}

/**
 * The input keeps its own text, so typing never waits for the URL. It takes the URL's words only when they change for
 * some other reason (a saved view, a reset, Back).
 */
export function useFilterField(): FilterField {
  const filters = useBoardFilters();
  const projectIds = useProjectFilter();
  const names = useFilterNames();
  const change = useChangeFilterTerms();
  const applyParams = useApplyFilterParams();
  const resetFilters = useResetFilters();
  const { text } = filters;
  const { mistakes } = useMemo(() => splitText(text, names), [text, names]);

  // Chips stay where they came in, whatever order the URL has them in.
  const known = useMemo(() => filterTerms({ filters, projectIds }), [filters, projectIds]);
  const [seen, setSeen] = useState<ReadonlyArray<string>>(() => known.map(termId));
  const ids = known.map(termId);
  if (seen.length !== ids.length || ids.some((id) => !seen.includes(id)))
    setSeen([...seen.filter((id) => ids.includes(id)), ...ids.filter((id) => !seen.includes(id))]);
  const terms = useMemo(() => inOrderSeen(known, seen), [known, seen]);

  const [draft, setDraft] = useState(() => splitText(text, names).words);
  // What this field has put in the URL and the URL hasn't shown yet, oldest first.
  const sent = useRef<string[]>([]);
  const latest = () => sent.current.at(-1) ?? text;
  useEffect(() => {
    const at = sent.current.indexOf(text);
    if (at >= 0) {
      sent.current = sent.current.slice(at + 1);
      return;
    }
    sent.current = [];
    // Only the names of mistakes depend on the board, not which words are plain.
    setDraft(splitText(text, NO_NAMES).words);
  }, [text]);

  /** Shows `next` in the input and writes its words, with what else changed, to the URL. */
  const write = (
    next: string,
    {
      update,
      tokens = splitText(latest(), names).mistakes,
    }: {
      update?: (terms: ReadonlyArray<FilterTerm>) => ReadonlyArray<FilterTerm>;
      tokens?: ReadonlyArray<Pick<Mistake, "token">>;
    } = {},
  ) => {
    setDraft(next);
    const words = joinText(wordsWhileTyping(next), tokens);
    const sameText = words === latest();
    if (sameText && !update) return;
    if (!sameText) sent.current.push(words);
    // Letters typed replace the page's entry, so Back goes to before the search. A filter is a step of its own.
    void change({ update, text: words }, { replace: !update });
  };
  const addAll = (added: ReadonlyArray<FilterTerm>) =>
    added.length === 0
      ? undefined
      : (now: ReadonlyArray<FilterTerm>) => added.reduce<ReadonlyArray<FilterTerm>>(addTerm, now);
  const take = (value: string, all: boolean) => {
    const taken = takeTerms(value, names, all);
    const kept = splitText(latest(), names).mistakes;
    const fresh = taken.mistakes.filter((mistake) => !kept.some((other) => other.token === mistake.token));
    write(taken.text, { update: addAll(taken.terms), tokens: [...kept, ...fresh] });
  };
  const beforeWord = () => draft.slice(0, draft.length - lastWord(draft).length);

  return {
    names,
    terms,
    mistakes,
    draft,
    type: (value) => take(value, false),
    pick: (term) => write(beforeWord().trimStart(), { update: addAll([term]) }),
    typeInstead: (value) => write(beforeWord() + value),
    finishWith: (value) => take(`${beforeWord()}${value} `, false),
    toggle: (key, value, not) => write(draft, { update: (now) => toggleValue(now, key, value, not) }),
    remove: (term) => write(draft, { update: (now) => now.filter((other) => termId(other) !== termId(term)) }),
    removeMistake: (mistake, instead) =>
      write(draft, {
        tokens: splitText(latest(), names).mistakes.filter((other) => other.token !== mistake.token),
        update: addAll(instead ? [instead] : []),
      }),
    edit: (token) => {
      const typed = [closeQuote(draft.trim()), "token" in token ? token.token : termText(token, names)]
        .filter(Boolean)
        .join(" ");
      if ("token" in token)
        write(typed, { tokens: splitText(latest(), names).mistakes.filter((other) => other.token !== token.token) });
      else write(typed, { update: (now) => now.filter((other) => termId(other) !== termId(token)) });
    },
    finish: () => take(draft, true),
    apply: (view) => {
      sent.current = [];
      setDraft(splitText(view.filters.q ?? "", names).words);
      void applyParams(view.filters);
    },
    reset: () => {
      setDraft("");
      sent.current = [];
      void resetFilters();
    },
  };
}
