// Layout adapted from T3 Code (apps/web/src/components/settings/SettingsSidebarNav.tsx), MIT — see NOTICE.
import { PARTS_ON_CONNECT, SETTINGS_ASK_QUESTION_MAX } from "@repo/contracts";
import { SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useMemo, useRef, useState } from "react";
import { isEditableTarget, isInsidePopup } from "~/components/layout/keyboard";
import { Button } from "~/components/ui/button";
import { SidebarContent, SidebarHeader, SidebarInput, SidebarMenuButton } from "~/components/ui/sidebar";
import { desktopBridge } from "~/lib/desktopBridge";
import { cn } from "~/lib/utils";
import { useMachineProviders } from "~/state/fleet";
import { useAskSettings } from "~/state/mutations";
import { useOperationSettings } from "~/state/queries";
import { usePalette } from "~/state/ui";
import { entryAt, settingsIndex, settingsLocation, type SettingsIndexEntry } from "./settingsIndex.logic";
import { SettingsAskRow, type AskState } from "../SettingsAskRow";
import { askMachine, askMachines, askStatus } from "../providers.logic";
import { orderMachines } from "../agents/machineProviders.logic";
import { useThisComputerInstanceId } from "../fleet/thisComputer";
import { isPageEntry } from "./settingsIndex.logic";
import { DESKTOP_ONLY_SECTIONS, isTargetShown } from "./settingsNav.logic";
import { useAbsentSettings } from "./useAbsentSettings";
import { useSettingsSetup } from "./useSettingsSetup";
import {
  activeOption,
  askEntries,
  isSearchShortcut,
  moveResult,
  optionAt,
  type PickedOption,
  searchSettings,
} from "./settingsSearch.logic";

// The Desktop app section only exists in the desktop shell; the preload runs before any of the page does.
const ALL_ENTRIES = settingsIndex().filter((entry) => desktopBridge() || !DESKTOP_ONLY_SECTIONS.has(entry.sectionId));

/**
 * The settings list with a search box above it. While something is typed the results take the list's place: the
 * setting's title with "Heading › Page" beneath. Arrows move through them, Enter opens one, Esc clears the box.
 * `/` and Ctrl/Cmd+F focus it from anywhere on the page. The first option is the Ask: the typed question put to
 * whichever provider the Ask operation resolves to, which answers and names the setting to go to. It starts highlighted when the text reads as a question.
 *
 * Below `md` the rail around it is a strip of icons with no room for the box, and below `sm` there is no rail: a
 * search button stands in for it, and `expanded` (the rail spread over the page) shows the box, until a pick, Esc in
 * the empty box or its close button.
 */
export function SettingsSearch({
  onOpen,
  expanded,
  onExpandedChange,
  children,
}: {
  onOpen: (entry: SettingsIndexEntry) => void;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  children: ReactNode;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  // The option picked by hand; what was typed picks the rest of the time, as the results can still change.
  const [picked, setPicked] = useState<PickedOption | null>(null);
  // Only what this setup has a page for: a result that opened another page would be a dead end.
  const setup = useSettingsSetup();
  const question = query.trim();
  const searching = question !== "";
  const absent = useAbsentSettings(searching);
  const entries = useMemo(
    () => ALL_ENTRIES.filter((entry) => isTargetShown(entry.page, isPageEntry(entry), setup) && !absent.has(entry.id)),
    [setup, absent],
  );
  const results = useMemo(() => searchSettings(entries, query), [entries, query]);
  // The options are the Ask row, then the results: `active` counts both.
  const optionCount = results.length + 1;
  const active = activeOption(query, results, picked);
  const askMutation = useAskSettings();
  const askState: AskState = askMutation.isPending
    ? { kind: "pending" }
    : askMutation.data
      ? { kind: "done", result: askMutation.data }
      : askMutation.isError
        ? { kind: "done", result: { ok: false, error: askMutation.error.message } }
        : { kind: "idle" };
  const answered = askMutation.data?.ok ? askMutation.data : null;
  const askTarget = answered?.settingId ? (entries.find((entry) => entry.id === answered.settingId) ?? null) : null;
  // The Ask runs on one of the machines: the one picked in its row, else this computer when it is one, else the first
  // connected.
  const machines = useMachineProviders(PARTS_ON_CONNECT).data?.machines;
  const thisComputer = useThisComputerInstanceId();
  const [askOn, setAskOn] = useState<string | null>(null);
  const ordered = useMemo(
    () => (machines ? orderMachines(machines, thisComputer) : undefined),
    [machines, thisComputer],
  );
  const machine = ordered ? askMachine(ordered, askOn) : undefined;
  const askChoices = useMemo(
    () => (ordered ? askMachines(ordered).map((m) => ({ id: m.machine.id, name: m.machine.name })) : []),
    [ordered],
  );
  const ask = askStatus(useOperationSettings("ask"), machine, ordered?.[0]?.machine.id);
  const askSetUp = entryAt(entries, ask.setUp?.entryId);

  const focusBox = () => {
    onExpandedChange(true);
    inputRef.current?.focus();
    inputRef.current?.select();
  };
  // Where the box was hidden, it can only take the focus once the rail has rendered expanded; the phone's search
  // button is in the header, outside this component.
  useEffect(() => {
    if (expanded) inputRef.current?.focus();
  }, [expanded]);

  const onShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || !isSearchShortcut(event)) return;
    // Ctrl/Cmd+F works from a text field too (it is the browser's find otherwise); a typed "/" must not be taken.
    if (event.key === "/" && isEditableTarget(event.target)) return;
    if (isInsidePopup(event.target) || usePalette.getState().open) return;
    event.preventDefault();
    focusBox();
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onShortcut(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (entry: SettingsIndexEntry) => {
    setQuery("");
    onExpandedChange(false);
    askMutation.reset();
    onOpen(entry);
  };

  const activateAsk = () => {
    if (ask.unavailable !== null || askMutation.isPending) return;
    // Its answer is read there: a setting found meanwhile doesn't take the highlight.
    setPicked({ ask: true });
    if (askTarget) choose(askTarget);
    // An answer that names no setting has nowhere to go; changing the question asks again.
    else if (!askMutation.data?.ok)
      askMutation.mutate({
        question,
        entries: askEntries(entries),
        ...(machine ? { machineId: machine.machine.id } : {}),
      });
  };

  return (
    <>
      <SidebarHeader className="pb-0">
        {expanded ? null : (
          <SidebarMenuButton
            aria-label="Search settings"
            title="Search settings"
            className="md:hidden"
            onClick={focusBox}
          >
            <SearchIcon />
          </SidebarMenuButton>
        )}
        <div
          className={cn(
            "flex h-8 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground focus-within:bg-sidebar-row-hover hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            !expanded && "max-md:hidden",
          )}
        >
          <SearchIcon aria-hidden className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <SidebarInput
            ref={inputRef}
            nativeInput
            type="search"
            role="combobox"
            aria-expanded={searching}
            aria-controls={searching ? listId : undefined}
            aria-activedescendant={searching && active < optionCount ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              // The answer belongs to the question that was asked.
              askMutation.reset();
              setPicked(null);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setPicked(optionAt(results, moveResult(active, event.key === "ArrowDown" ? 1 : -1, optionCount)));
              } else if (event.key === "Enter") {
                if (!searching) return;
                event.preventDefault();
                if (active === 0) activateAsk();
                else if (results[active - 1]) choose(results[active - 1]!);
              } else if (event.key === "Escape") {
                event.preventDefault();
                if (query) setQuery("");
                else {
                  event.currentTarget.blur();
                  onExpandedChange(false);
                }
              }
            }}
            maxLength={SETTINGS_ASK_QUESTION_MAX}
            placeholder="Search settings"
            aria-label="Search settings"
            className="min-w-0 flex-1"
          />
          {query ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0 md:hidden"
              aria-label="Close search"
              onClick={() => onExpandedChange(false)}
            >
              <XIcon className="size-3" />
            </Button>
          )}
        </div>
      </SidebarHeader>
      {searching ? (
        <SidebarContent>
          <div ref={listRef} id={listId} role="listbox" aria-label="Settings search results" className="p-2">
            <SettingsAskRow
              id={`${listId}-0`}
              question={question}
              active={active === 0}
              status={ask}
              state={askState}
              target={askTarget}
              onActivate={activateAsk}
              onHover={() => setPicked({ ask: true })}
              onSetUp={() => askSetUp && choose(askSetUp)}
              machines={askChoices}
              machineId={machine?.machine.id ?? null}
              onPickMachine={(id) => {
                setAskOn(id);
                askMutation.reset();
              }}
            />
            {results.length === 0 ? (
              <p role="status" className="px-2 py-3 text-sm text-sidebar-muted-foreground">
                No settings found
              </p>
            ) : (
              results.map((entry, index) => (
                // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- the focused combobox input takes the keys
                <div
                  key={entry.id}
                  id={`${listId}-${index + 1}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={index + 1 === active}
                  className={cn(
                    "cursor-pointer rounded-md px-2 py-1.5",
                    index + 1 === active
                      ? "bg-sidebar-row-active text-sidebar-foreground"
                      : "hover:bg-sidebar-row-hover",
                  )}
                  onMouseMove={() => setPicked({ id: entry.id })}
                  // The input keeps focus, so a click must not blur it before the pick lands.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(entry)}
                >
                  <div className="truncate text-sm font-medium text-sidebar-foreground">{entry.title}</div>
                  <div className="truncate text-xs text-sidebar-muted-foreground">{settingsLocation(entry)}</div>
                </div>
              ))
            )}
          </div>
        </SidebarContent>
      ) : (
        children
      )}
    </>
  );
}
