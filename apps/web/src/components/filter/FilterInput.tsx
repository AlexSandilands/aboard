import { useState, type KeyboardEvent, type RefObject } from "react";
import { cn } from "~/lib/utils";
import { MistakeChip, TermChip } from "./FilterChips";
import type { Suggestion, Suggestions } from "./filterSuggest.logic";
import { lastWord, termId } from "./filterTerms.logic";
import type { FilterField } from "./useFilterField";
import { useCountedTasks } from "./useFilterNames";
import type { FilterPanels } from "./useFilterPanels";

export const SUGGESTIONS_ID = "filter-suggestions";
export const optionId = (option: Suggestion) => `filter-option-${option.id}`;

const NONE: Suggestions = { note: null, groups: [], more: 0, tip: null };

/** The list under the field while a word is typed, and which of its options Enter takes. */
export interface Suggesting {
  suggestions: Suggestions;
  /** A word is being typed, so the list takes the panel's place. */
  on: boolean;
  marked: Suggestion | null;
  choose: (option: Suggestion) => void;
  /** Marks the option this many further down. */
  step: (by: number) => void;
  /** The word has changed: back to the first option. */
  restart: () => void;
}

/** Without `startsTyping` it opens on the panel, though words are searched for: the list comes once they are changed. */
export function useSuggesting(
  panels: FilterPanels | null,
  field: FilterField,
  onClose: () => void,
  startsTyping = false,
): Suggesting {
  const tasks = useCountedTasks();
  const [at, setAt] = useState(0);
  const [typing, setTyping] = useState(startsTyping);
  const suggestions = panels?.suggest(field.draft, field.names, tasks) ?? NONE;
  const options = suggestions.groups.flatMap((group) => group.options);
  return {
    suggestions,
    on: typing && lastWord(field.draft) !== "",
    marked: options[at] ?? null,
    choose: (option) => {
      setAt(0);
      setTyping(option.kind === "key");
      if (option.kind === "term") {
        if (option.typed === null) field.pick(option.term);
        else field.finishWith(option.typed);
      } else if (option.kind === "key") field.typeInstead(option.text);
      else onClose();
    },
    step: (by) => setAt((now) => Math.min(Math.max(now + by, 0), options.length - 1)),
    restart: () => {
      setAt(0);
      setTyping(true);
    },
  };
}

/** The chips and the input after them, on as many lines as they need. */
export function FilterInput({
  field,
  suggesting,
  inputRef,
  onClose,
  onDown,
  large = false,
}: {
  field: FilterField;
  suggesting: Suggesting;
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  /** Down with no list to go through: into the panel. */
  onDown?: () => void;
  large?: boolean;
}) {
  const { terms, mistakes, draft, names } = field;
  const { on, marked } = suggesting;
  const focus = () => inputRef.current?.focus({ preventScroll: true });
  const editing = (token: Parameters<FilterField["edit"]>[0]) => {
    field.edit(token);
    suggesting.restart();
    focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // The key that takes a suggestion while a word is composed isn't meant for the field.
    if (event.nativeEvent.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (on) suggesting.step(event.key === "ArrowDown" ? 1 : -1);
        else if (event.key === "ArrowDown" && onDown) onDown();
        else return;
        break;
      case "Tab":
        // Tab finishes a filter, but goes on from a plain word.
        if (event.shiftKey || !on || !marked || marked.kind === "search") return;
        suggesting.choose(marked);
        break;
      case "Enter":
        if (!on) onClose();
        else if (marked) suggesting.choose(marked);
        else field.finish();
        break;
      case "Backspace": {
        const last = mistakes.at(-1) ?? terms.at(-1);
        if (event.currentTarget.value !== "" || !last) return;
        editing(last);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a click beside the input is a click on it
    <div
      onClick={(event) => {
        if (event.target === event.currentTarget) focus();
      }}
      className={cn(
        "flex min-w-0 flex-1 cursor-text flex-wrap items-center gap-1",
        large ? "max-h-40" : "max-h-24",
        "overflow-y-auto",
      )}
    >
      {terms.map((term) => (
        <TermChip
          key={termId(term)}
          term={term}
          names={names}
          large={large}
          onEdit={() => editing(term)}
          onRemove={() => field.remove(term)}
        />
      ))}
      {mistakes.map((mistake) => (
        <MistakeChip
          key={mistake.token}
          mistake={mistake}
          large={large}
          onEdit={() => editing(mistake)}
          onRemove={() => field.removeMistake(mistake)}
        />
      ))}
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="Filter tasks"
        aria-autocomplete="list"
        aria-expanded={on}
        aria-controls={on ? SUGGESTIONS_ID : undefined}
        aria-activedescendant={on && marked ? optionId(marked) : undefined}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="search"
        value={draft}
        onChange={(event) => {
          field.type(event.currentTarget.value);
          suggesting.restart();
        }}
        onKeyDown={onKeyDown}
        placeholder={
          terms.length + mistakes.length > 0
            ? undefined
            : large
              ? "Words, or label:bug"
              : "Type words, or a filter such as label:bug"
        }
        className={cn(
          "min-w-4 max-w-full flex-auto bg-transparent outline-none field-sizing-content placeholder:text-muted-foreground/80",
          // 16 px at least: Safari zooms the page into a smaller field.
          large ? "h-8 text-[max(1rem,16px)]" : "h-5.5 text-sm",
        )}
      />
    </div>
  );
}
