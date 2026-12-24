// Settings › Cortex (docs/features/fleet.md#the-cortex-page): Cortex and its machines, as a map or a list. Both only
// choose what the settings are for.
import { ListIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useFleet } from "~/state/fleet";
import { type CortexPageMode, useCortexPage, useSettingsNav } from "~/state/ui";
import { SplitBack, SplitCard, SplitList, SplitListAction, SplitListItem } from "../agents/SplitCard";
import { useThisComputerLine } from "../fleet/thisComputer";
import { type FollowedMove, useMoveLine } from "../serverMove/MoveLine";
import { SettingsGroup, SettingsNote } from "../shell/settingsLayout";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";
import { CortexDetail } from "./CortexDetail";
import { CortexMap } from "./CortexMap";
import { MachineTile, Orb, STATUS_DOT } from "./look";
import { MachineDetail } from "./MachineDetail";
import { MachineFilters, type MachineSearch, MachineSearchInput } from "./MachineSearch";
import {
  CARDS_UP_TO,
  CORTEX,
  isListTarget,
  matches,
  pickedByTarget,
  type CortexHome,
  type MachineView,
} from "./machines.logic";
import { useAddMachine } from "./useAddMachine";
import { type CortexServer, useCortexHome, useCortexServer, useMachine, useMachineViews } from "./useCortex";

/** Narrower than this, a map's cards are too small to read: the list stands in for it. */
const MAP_FROM = 560;
/** How long a request to open a part of Settings waits for its page, as SettingsScroller's. */
const REQUEST_TTL_MS = 3000;
const NO_SEARCH: MachineSearch = { query: "", filter: "all", only: false };

/** What a link or the address asked the page to open at. */
function askedFor(): string {
  const target = useSettingsNav.getState().scrollTarget;
  if (target && Date.now() - target.at < REQUEST_TTL_MS) return target.id;
  return decodeURIComponent(window.location.hash.slice(1));
}

/** What the page's settings are for, which a link to a machine or to one of Cortex's settings picks too. */
function useSelection() {
  const target = useSettingsNav((s) => s.scrollTarget);
  const [first] = useState(askedFor);
  const [selected, setSelected] = useState(() => pickedByTarget(first) ?? CORTEX);
  // On a phone the list and the settings take turns.
  const [opened, setOpened] = useState(() => pickedByTarget(first) !== null);
  // Only a link opens the window: an address reloaded later doesn't.
  const [connectingT3, setConnectingT3] = useState(() => first.endsWith(".t3") && target?.id === first);
  const [answered, setAnswered] = useState(target?.nonce);
  if (target && target.nonce !== answered) {
    setAnswered(target.nonce);
    const picked = pickedByTarget(target.id);
    if (picked) {
      setSelected(picked);
      setOpened(true);
      setConnectingT3(target.id.endsWith(".t3"));
    } else if (isListTarget(target.id)) setOpened(false);
  }
  const select = useCallback((id: string) => {
    setSelected(id);
    setConnectingT3(false);
  }, []);
  return { selected, select, opened, setOpened, connectingT3, setConnectingT3 };
}

export function CortexPage() {
  const { mode, setMode } = useCortexPage();
  const [width, setWidth] = useState(0);
  const measure = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = measure.current!;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const roomy = width >= MAP_FROM;
  const map = roomy && mode === "map";
  const { data: machines, error } = useMachineViews();
  const server = useCortexServer();
  return (
    <>
      <SettingsTopBar
        page="cortex"
        actions={
          roomy ? (
            <ToggleGroup
              aria-label="Show machines as"
              value={[mode]}
              onValueChange={(next: unknown[]) => next[0] && setMode(next[0] as CortexPageMode)}
            >
              <ToggleGroupItem value="map">
                <NetworkIcon aria-hidden />
                Map
              </ToggleGroupItem>
              <ToggleGroupItem value="list">
                <ListIcon aria-hidden />
                List
              </ToggleGroupItem>
            </ToggleGroup>
          ) : null
        }
      />
      <SettingsScroller fit={!map}>
        <div ref={measure} id="server.fleet" className="scroll-mt-4 space-y-4">
          {width === 0 ? null : machines && server ? (
            <Machines machines={machines} server={server} map={map} width={width} />
          ) : (
            <SettingsGroup>
              <SettingsNote>{error ? error.message : "Loading machines..."}</SettingsNote>
            </SettingsGroup>
          )}
        </div>
      </SettingsScroller>
    </>
  );
}

function Machines({
  machines,
  server,
  map,
  width,
}: {
  machines: readonly MachineView[];
  server: CortexServer;
  map: boolean;
  width: number;
}) {
  const home = useCortexHome();
  const { selected, select, opened, setOpened, connectingT3, setConnectingT3 } = useSelection();
  const [search, setSearch] = useState(NO_SEARCH);
  const onSearch = useCallback((change: Partial<MachineSearch>) => setSearch((s) => ({ ...s, ...change })), []);
  const [flyingTo, setFlyingTo] = useState<{ id: string } | null>(null);
  // One tick per click on the map, which brings the settings into view.
  const [picks, setPicks] = useState(0);
  const pickOnMap = useCallback(
    (id: string) => {
      select(id);
      setPicks((n) => n + 1);
    },
    [select],
  );
  const { add, dialog } = useAddMachine();
  const onAdd = useReadOnly() ? null : add;
  const [followed, setFollowed] = useState<FollowedMove>({ open: false, allowUrl: null });
  const moveLine = useMoveLine(followed, setFollowed);
  const thisComputerLine = useThisComputerLine(useFleet().data);

  // One that was removed leaves Cortex picked.
  const machine = useMachine(selected);
  const many = machines.length > CARDS_UP_TO;
  const goToFirst = () => {
    const first = machines.find((m) => matches(m, search.query, search.filter));
    if (!first) return;
    select(first.id);
    if (map) setFlyingTo({ id: first.id });
    else setOpened(true);
  };
  const tools = { machines, search, onSearch };
  const detail = (back?: ReactNode) => (
    <div className="@container/detail">
      {machine ? (
        <MachineDetail
          key={machine.id}
          machine={machine}
          server={server}
          several={machines.length > 1}
          connectingT3={connectingT3}
          onConnectT3={setConnectingT3}
          onAdd={onAdd}
          back={back}
        />
      ) : (
        <CortexDetail
          home={home}
          count={machines.length}
          server={server}
          back={back}
          onMoving={(allowUrl) => setFollowed({ open: true, allowUrl })}
        />
      )}
    </div>
  );
  return (
    <>
      {map ? (
        <>
          <SettingsGroup className="overflow-clip">
            {moveLine}
            {thisComputerLine}
            {many ? (
              <div className="flex flex-wrap items-center gap-x-4 px-3 sm:px-4">
                <MachineSearchInput {...tools} onEnter={goToFirst} className="min-w-40 flex-1" />
                <MachineFilters {...tools} map />
                <Button id="server.fleet.add" size="xs" variant="outline" disabled={!onAdd} onClick={add}>
                  <PlusIcon />
                  Add machine
                </Button>
              </div>
            ) : null}
            <CortexMap
              machines={machines}
              home={home}
              width={width - 2}
              selected={machine?.id ?? CORTEX}
              onSelect={pickOnMap}
              search={search}
              flyingTo={flyingTo}
              onAdd={onAdd}
            />
          </SettingsGroup>
          <Below picks={picks}>{detail()}</Below>
        </>
      ) : (
        <>
          {moveLine || thisComputerLine ? (
            <SettingsGroup>
              {moveLine}
              {thisComputerLine}
            </SettingsGroup>
          ) : null}
          <MachineList
            machines={machines}
            home={home}
            selected={machine?.id ?? CORTEX}
            onPick={(id) => {
              select(id);
              setOpened(true);
            }}
            opened={opened}
            tools={many ? <ListTools {...tools} onEnter={goToFirst} /> : null}
            shown={many ? machines.filter((m) => matches(m, search.query, search.filter)) : machines}
            onAdd={onAdd}
          >
            {detail(<SplitBack label="All machines" onBack={() => setOpened(false)} />)}
          </MachineList>
        </>
      )}
      {dialog}
    </>
  );
}

/** The settings of what the map has picked. After a click they come into view when the window is too short to show them. */
function Below({ picks, children }: { picks: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(picks);
  useEffect(() => {
    if (picks === seen.current) return;
    seen.current = picks;
    const el = ref.current!;
    const scroller = el.closest<HTMLElement>("[data-settings-scroller]")!;
    const short = el.getBoundingClientRect().top + 190 - scroller.getBoundingClientRect().bottom;
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (short > 0) scroller.scrollBy({ top: short, behavior: calm ? "auto" : "smooth" });
  }, [picks]);
  return (
    <div ref={ref}>
      <SettingsGroup>{children}</SettingsGroup>
    </div>
  );
}

const ListTools = ({ onEnter, ...tools }: Parameters<typeof MachineFilters>[0] & { onEnter: () => void }) => (
  <div className="shrink-0 pb-2">
    <MachineSearchInput {...tools} onEnter={onEnter} className="px-3 sm:px-4" />
    <MachineFilters {...tools} className="px-2 sm:px-3" />
  </div>
);

function MachineList({
  machines,
  shown,
  home,
  selected,
  onPick,
  opened,
  tools,
  onAdd,
  children,
}: {
  machines: readonly MachineView[];
  /** Those a search and a filter leave. */
  shown: readonly MachineView[];
  home: CortexHome;
  selected: string;
  onPick: (id: string) => void;
  opened: boolean;
  tools: ReactNode;
  onAdd: (() => void) | null;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  // Coming from the map with a machine picked: the list starts at it.
  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (row && list.current) list.current.scrollTop = Math.max(0, row.offsetTop - list.current.clientHeight / 2);
  }, [machines.length]);
  // On a phone the settings take the list's place in one scroller: they start at their top, and going back finds the
  // list where it was.
  const left = useRef(0);
  const were = useRef(opened);
  const scroller = () => list.current!.closest<HTMLElement>("[data-settings-scroller]")!;
  const pick = (id: string) => {
    left.current = scroller().scrollTop;
    onPick(id);
  };
  useLayoutEffect(() => {
    if (were.current === opened) return;
    were.current = opened;
    const hidden = list.current!.offsetParent === null;
    if (opened && hidden) scroller().scrollTop = 0;
    if (!opened) scroller().scrollTop = left.current;
  }, [opened]);
  return (
    <SplitCard
      panes={selected}
      detailOpen={opened}
      list={
        <SplitList label="Cortex and its machines">
          <SplitListItem
            icon={<Orb home={home.icon} size={24} />}
            title="Cortex"
            subtitle={home.line}
            selected={selected === CORTEX}
            onSelect={() => pick(CORTEX)}
          />
          {tools}
          <div
            ref={list}
            className={cn(
              "relative @min-[48rem]/split:min-h-0 @min-[48rem]/split:overflow-y-auto @min-[48rem]/split:overscroll-contain",
              tools !== null && "[&_[role=option]]:py-2",
            )}
          >
            {shown.map((m) => (
              <SplitListItem
                key={m.id}
                icon={<MachineTile kind={m.kind} />}
                title={m.name}
                subtitle={
                  <span className="flex items-center gap-1.5">
                    <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[m.state])} />
                    <span className="truncate">{[m.line, m.note].filter(Boolean).join(" · ")}</span>
                  </span>
                }
                selected={m.id === selected}
                onSelect={() => pick(m.id)}
                dimmed={m.state === "offline"}
              />
            ))}
            {shown.length === 0 && machines.length > 0 ? (
              <p role="status" className="m-0 px-3 py-3 text-sm text-muted-foreground sm:px-4">
                No machine matches.
              </p>
            ) : null}
          </div>
          <SplitListAction
            id="server.fleet.add"
            icon={<PlusIcon className="size-4 shrink-0" />}
            label="Add machine"
            disabled={!onAdd}
            onClick={() => onAdd?.()}
          />
        </SplitList>
      }
    >
      {children}
    </SplitCard>
  );
}
