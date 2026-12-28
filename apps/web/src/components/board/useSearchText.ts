import { useEffect, useRef, useState } from "react";
import { useBoardFilters, useSetBoardFilters } from "./boardNavigation";

/**
 * The board's `?q=` as a text field's value. The field keeps its own text so typing never waits for the URL, and
 * takes the URL's only when it changes for some other reason (a saved view, a reset, Back).
 */
export function useSearchText(): [string, (value: string) => void] {
  const text = useBoardFilters().text;
  const setFilters = useSetBoardFilters();
  const [draft, setDraft] = useState(text);
  // What this field has put in the URL and the URL hasn't shown yet, oldest first.
  const sent = useRef<string[]>([]);
  useEffect(() => {
    const at = sent.current.indexOf(text);
    if (at >= 0) {
      sent.current = sent.current.slice(at + 1);
      return;
    }
    sent.current = [];
    setDraft(text);
  }, [text]);
  return [
    draft,
    (value) => {
      setDraft(value);
      sent.current.push(value.trim());
      void setFilters({ text: value.trim() }, { replace: true });
    },
  ];
}
