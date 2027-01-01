// Settings › Cortex (docs/features/fleet.md#the-cortex-page): Cortex and its machines, as a map or a list. Both only
// choose what the settings are for.
import { ListIcon, Maximize2Icon, NetworkIcon, PlusIcon } from "lucide-react";
import { useSplitScroll } from "../agents/useSplitScroll";
import {
  type Dispatch,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "~/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { useReadOnly } from "~/state/connection";
import { useFleet } from "~/state/fleet";
import { type CortexPageMode, useCortexPage, useSettingsNav } from "~/state/ui";
import { SplitBack, SplitCard, SplitList, SplitListAction, SplitListItem } from "../agents/SplitCard";
import { useThisComputerLine } from "../fleet/thisComputer";
import { type FollowedMove, useMoveLine } from "../serverMove/MoveLine";
import { CardGroup } from "~/components/shared/CardGroup";
import { SettingsNote } from "../shell/settingsLayout";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";
import { CortexDetail } from "./CortexDetail";
import { CortexUpdateBadge } from "./CortexUpdateSection";
import { CortexMap } from "./CortexMap";
import { coveredBy, type LargeMap, type LargeMapStep, nextLargeMap, settingsCoverAll, SHUT } from "./largeMap.logic";
import { LargeMapWindow, MapSlot } from "./LargeMapWindow";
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
import { roomFor, sameSize, type Size } from "./mapLayout.logic";
import { useAddMachine } from "./useAddMachine";
import { type CortexServer, useCortexHome, useCortexServer, useMachine, useMachineViews } from "./useCortex";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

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
  const [large, step] = useReducer(nextLargeMap, SHUT);
  // The page keeps its height while the large map is over it, so closing finds it where it was scrolled to.
  const [kept, setKept] = useState(0);
  const openLarge = (settings: boolean) => {
    setKept(measure.current!.offsetHeight);
    step({ to: "open", settings });
  };
  const largeButton = useRef<HTMLButtonElement>(null);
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
          ) : width > 0 && machines && server ? (
            // Too narrow for the map on the page, so it has only the large one.
            <Button ref={largeButton} size="xs" variant="outline" onClick={() => openLarge(false)}>
              <Maximize2Icon />
              Map
            </Button>
          ) : null
        }
      />
      <SettingsScroller fit={!map}>
        <div
          ref={measure}
          id={"server.fleet" satisfies SettingId}
          className="scroll-mt-4 space-y-4"
          style={{ minHeight: large.open ? kept : undefined }}
        >
          {width === 0 ? null : machines && server ? (
            <Machines
              machines={machines}
              server={server}
              map={map}
              width={width}
              large={large}
              step={step}
              openLarge={openLarge}
              largeButton={largeButton}
            />
          ) : (
            <CardGroup>
              <SettingsNote>{error ? error.message : "Loading machines..."}</SettingsNote>
            </CardGroup>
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
  large,
  step,
  openLarge,
  largeButton,
}: {
  machines: readonly MachineView[];
  server: CortexServer;
  map: boolean;
  width: number;
  large: LargeMap;
  step: Dispatch<LargeMapStep>;
  openLarge: (settings: boolean) => void;
  /** The button that opens the large map where the page has none. */
  largeButton: RefObject<HTMLButtonElement | null>;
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
      step({ to: "pick" });
    },
    [select, step],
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
    if (map || large.open) {
      setFlyingTo({ id: first.id });
      step({ to: "pick" });
    } else setOpened(true);
  };

  // The map is drawn into an element of its own, which moves between the page and the large map's window: one map, which
  // keeps its place, its zoom and its canvas.
  const [host] = useState(() => {
    const el = document.createElement("div");
    el.className = "h-full rounded-[inherit]";
    return el;
  });
  const [room, setRoom] = useState<Size | null>(null);
  // The observer says the size again when it begins to watch: the same one is no change.
  const measured = useCallback((size: Size) => setRoom((was) => (was && sameSize(was, size) ? was : size)), []);
  const view = large.open ? room : null;
  const covered = coveredBy(large, view);
  const behind = large.open && large.settings && settingsCoverAll(view);
  const layout = map || !view ? { width: width - 2 } : roomFor(view);
  // On a phone the list stands in for the page's map, with the settings that were open.
  const close = () => {
    setOpened(large.settings);
    // Measured anew the next time: the window may have another size by then.
    setRoom(null);
    step({ to: "close" });
  };
  // Closed, the button that opened it has the focus again. Not left to the window: that button is only now back.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !large.open)
      (host.querySelector<HTMLElement>("[data-expand]") ?? largeButton.current)?.focus();
    wasOpen.current = large.open;
  }, [large.open, host, largeButton]);
  // A link to a machine, followed in the large map.
  const nonce = useSettingsNav((s) => s.scrollTarget?.nonce);
  const followedNonce = useRef(nonce);
  useEffect(() => {
    if (nonce === followedNonce.current) return;
    followedNonce.current = nonce;
    if (pickedByTarget(useSettingsNav.getState().scrollTarget?.id ?? "")) step({ to: "pick" });
  }, [nonce, step]);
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
  const searchRow = (
    <>
      <MachineSearchInput {...tools} onEnter={goToFirst} className="min-w-40 flex-1" />
      <MachineFilters {...tools} map />
      <Button id={"server.fleet.add" satisfies SettingId} size="xs" variant="outline" disabled={!onAdd} onClick={add}>
        <PlusIcon />
        Add machine
      </Button>
    </>
  );
  return (
    <>
      {map || large.open
        ? createPortal(
            <CortexMap
              machines={machines}
              home={home}
              {...layout}
              view={view}
              covered={covered}
              behind={behind}
              onExpand={large.open ? null : () => openLarge(machine !== undefined)}
              selected={machine?.id ?? CORTEX}
              onSelect={pickOnMap}
              search={search}
              flyingTo={flyingTo}
              onAdd={onAdd}
            />,
            host,
          )
        : null}
      {large.open ? (
        <LargeMapWindow
          host={host}
          onSize={measured}
          tools={many ? searchRow : null}
          line={moveLine}
          settings={large.settings ? detail() : null}
          settingsOf={machine?.id ?? CORTEX}
          coversAll={settingsCoverAll(view)}
          onBack={() => (large.settings ? step({ to: "back" }) : close())}
          onCloseSettings={() => step({ to: "close-settings" })}
          onClose={close}
        >
          {dialog}
        </LargeMapWindow>
      ) : map ? (
        <>
          <CardGroup className="overflow-clip">
            {moveLine}
            {thisComputerLine}
            {many ? <div className="flex flex-wrap items-center gap-x-4 px-3 sm:px-4">{searchRow}</div> : null}
            <MapSlot host={host} />
          </CardGroup>
          <Below picks={picks}>{detail()}</Below>
        </>
      ) : (
        <>
          {moveLine || thisComputerLine ? (
            <CardGroup>
              {moveLine}
              {thisComputerLine}
            </CardGroup>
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
      {large.open ? null : dialog}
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
      <CardGroup>{children}</CardGroup>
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
  const keepPlace = useSplitScroll(list, opened);
  const pick = (id: string) => {
    keepPlace();
    onPick(id);
  };
  return (
    <SplitCard
      panes={selected}
      detailOpen={opened}
      list={
        <SplitList label="Cortex and its machines">
          <SplitListItem
            icon={<Orb home={home.icon} size={24} />}
            title="Cortex"
            badge={<CortexUpdateBadge />}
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
