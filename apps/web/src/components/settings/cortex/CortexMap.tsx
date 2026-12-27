// The Cortex map: Cortex as the fixture in the middle, its machines around it. Drag to move, zoom in, and a light turns
// into the machine's box. What moves means something: light runs along a line while agents are working there.
import { FocusIcon, Maximize2Icon, MinusIcon, PlusIcon } from "lucide-react";
import {
  type Dispatch,
  type KeyboardEvent,
  memo,
  type MouseEvent,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "~/components/ui/button";
import { isKeyboardFocus } from "~/lib/lastInput";
import { cn } from "~/lib/utils";
import { MachineTile, Orb, STATUS_DOT } from "./look";
import type { MachineSearch } from "./MachineSearch";
import { CARDS_UP_TO, chosenOnMap, CORTEX, matches, type CortexHome, type MachineView } from "./machines.logic";
import {
  BOX,
  constellation,
  fan,
  type MapLayout,
  narrowed as few,
  nearestSpot,
  nextStop,
  type Size,
  tabStop,
} from "./mapLayout.logic";
import { type Level, useMapCamera } from "./useMapCamera";
import { orbScale, useMapSky } from "./useMapSky";

/** A spot for the camera to put an element at; `grows` with the zoom, as the cards do. */
const at = (x: number, y: number, grows = false) => ({
  "data-x": x,
  "data-y": y,
  "data-grows": grows ? "" : undefined,
});

export interface CortexMapProps {
  machines: readonly MachineView[];
  home: CortexHome;
  /** The room it is laid out for; as tall as it needs where that isn't said. */
  width: number;
  height?: number;
  /** The large map's room, which it is seen in instead of its own. */
  view: Size | null;
  /** How much of the right of that a picked machine's settings cover. */
  covered: number;
  /** They cover all of it. */
  behind: boolean;
  /** Opens it large; null while it is. */
  onExpand: (() => void) | null;
  /** A machine's id, or CORTEX. */
  selected: string;
  /** Keep it the same function: every machine on the map holds it. */
  onSelect: (id: string) => void;
  search: MachineSearch;
  /** A machine to fly to, from the search; a new object flies there again. */
  flyingTo: { id: string } | null;
  /** Null while machines can't be added. */
  onAdd: (() => void) | null;
}

export function CortexMap({
  machines: every,
  home,
  width,
  height,
  view: large,
  covered,
  behind,
  onExpand,
  selected,
  onSelect,
  search: { query, filter, only },
  flyingTo,
  onAdd,
}: CortexMapProps) {
  const swarm = every.length > CARDS_UP_TO;
  const narrow = swarm && (query.trim() !== "" || filter !== "all");
  const without = narrow && only;
  const machines = useMemo(
    () => (without ? every.filter((m) => matches(m, query, filter)) : every),
    [every, without, query, filter],
  );
  const agents = useMemo(() => every.reduce((sum, m) => sum + m.running, 0), [every]);
  const cards = machines.length <= CARDS_UP_TO;
  const layout = useMemo(
    () =>
      !cards
        ? constellation(machines.length, width, height)
        : swarm
          ? few(machines.length, width, height)
          : fan(machines.length, width, true, height),
    [cards, swarm, machines.length, width, height],
  );
  const frame = useMemo(
    () => large ?? { width: layout.width, height: layout.height },
    [large, layout.width, layout.height],
  );
  const lit = useMemo(() => machines.map((m) => cards || matches(m, query, filter)), [machines, cards, query, filter]);
  const [hover, setHover] = useState<string | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const { camRef, movedRef, view, zoom, flyTo, clear, reset, limits, settle } = useMapCamera(
    stage,
    layout,
    frame,
    covered,
    cards,
    chosenOnMap({ query, filter, only }),
  );
  // What this render put on the map isn't anywhere on it yet.
  useLayoutEffect(settle);
  const focus = hover ?? selected;
  const scene = useMemo(
    () => ({ layout, frame, machines, lit, cards, focus, agents }),
    [layout, frame, machines, lit, cards, focus, agents],
  );
  const still = useMapSky(stage, camRef, movedRef, scene, behind);

  // In a ref: a new function each time a machine changes would draw all of them again.
  const drawn = useRef(scene);
  useLayoutEffect(() => {
    drawn.current = scene;
  }, [scene]);
  /** The machine whose light is closest to the pointer, and how far away on screen. */
  const closest = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      const from = stage.current!.getBoundingClientRect();
      const { k, x, y } = camRef.current;
      const spot = { x: (e.clientX - from.left - x) / k, y: (e.clientY - from.top - y) / k };
      const { machines: all, layout: l } = drawn.current;
      const i = nearestSpot(l.spots, spot);
      const light = l.spots[i];
      return light && all[i] ? { id: all[i].id, away: Math.hypot(light.x - spot.x, light.y - spot.y) * k } : null;
    },
    [camRef],
  );
  /** The machine the pointer means when it is on the one with `id`. Enter, and a box, mean their own. */
  const pointed = useCallback(
    (e: MouseEvent<HTMLElement>, id: string) => {
      if (e.currentTarget.dataset.boxed !== undefined || (e.type === "click" && e.detail === 0)) return id;
      const light = closest(e);
      // A name reaches past its light, so it means its own machine, unless the pointer is right on another's light.
      const onName = (e.target as HTMLElement).closest("[data-name]") !== null;
      return light && (!onName || light.away <= 8) ? light.id : id;
    },
    [closest],
  );
  // A light that came to the front between press and release leaves the click to the map itself.
  const onClick = (e: MouseEvent<HTMLElement>) => {
    if (e.target !== e.currentTarget || cards || view.level === "boxes") return;
    const light = closest(e);
    if (light && light.away <= roomOf(view.level, layout.cell) / 2) onSelect(light.id);
  };

  // The search's Enter goes there, close in. Any other pick opens its settings over the large map, and moves out from
  // under them. One effect: Enter does both at once, and the second flight would cut off the first.
  const flown = useRef(flyingTo);
  const follow = useEffectEvent(() => {
    const spotOf = (id: string | undefined) => layout.spots[machines.findIndex((m) => m.id === id)];
    if (flyingTo !== flown.current) {
      flown.current = flyingTo;
      const found = spotOf(flyingTo?.id);
      if (found) return flyTo(found);
    }
    const spot = spotOf(selected);
    const { k, x } = camRef.current;
    const half = cards ? (layout.cell / 2) * k : view.level === "boxes" ? BOX.width / 2 : 20;
    if (spot && covered > 0 && spot.x * k + x + half > frame.width - covered) clear(spot);
  });
  useEffect(() => follow(), [flyingTo, selected, covered]);

  // One tab stop for the machines, then the arrow keys: hundreds of stops would be a trap.
  const stop = tabStop(
    lit,
    machines.findIndex((m) => m.id === selected),
  );
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("[data-fixed]") || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") return zoom(1.5);
    if (e.key === "-") return zoom(1 / 1.5);
    if (e.key === "0") return reset();
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    const here = document.activeElement?.closest<HTMLElement>("[data-machine]")?.dataset.at;
    if (!by || here === undefined) return;
    e.preventDefault();
    const to = nextStop(lit, Number(here), by);
    stage.current?.querySelector<HTMLElement>(`[data-at="${to}"]`)?.focus({ preventScroll: true });
    const spot = layout.spots[to]!;
    const x = spot.x * camRef.current.k + camRef.current.x;
    const y = spot.y * camRef.current.k + camRef.current.y;
    if (x < 60 || x > frame.width - covered - 60 || y < 30 || y > frame.height - 30) flyTo(spot, camRef.current.k);
  };
  const seen = useMemo(() => new Set(view.seen ? view.seen.split(",").map(Number) : []), [view.seen]);
  const { min, max } = limits();
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the keys move between the buttons in it
    <div
      ref={stage}
      role="group"
      aria-label="Cortex and its machines"
      onKeyDown={onKeyDown}
      onClick={onClick}
      className={cn(
        "cortex-stage relative isolate overflow-clip rounded-[inherit] select-none",
        still && "cortex-still",
      )}
      style={{ height: frame.height }}
    >
      <canvas aria-hidden className="cortex-sky pointer-events-none absolute inset-0 -z-10 size-full" />
      <div className="cortex-at -z-10" {...at(layout.cx, layout.cy)} style={{ scale: orbScale(view.k, cards) }}>
        <span
          aria-hidden
          className="cortex-halo pointer-events-none absolute rounded-full"
          style={{ width: layout.orb * 3.1, height: layout.orb * 3.1 }}
        />
      </div>
      {cards
        ? machines.map((m, i) => (
            // Not the key of its light below, which would keep the scale the camera gave the card.
            <div key={`card:${m.id}`} className="cortex-at" {...at(layout.spots[i]!.x, layout.spots[i]!.y, true)}>
              <Box machine={m} index={i} width={layout.cell} selected={m.id === selected} onSelect={onSelect} />
            </div>
          ))
        : machines.map((m, i) => (
            <div
              key={m.id}
              className={cn("cortex-at", m.id === hover && "z-10")}
              {...at(layout.spots[i]!.x, layout.spots[i]!.y)}
            >
              <Star
                machine={m}
                index={i}
                cell={layout.cell}
                level={view.level}
                near={seen.has(i)}
                selected={m.id === selected}
                dim={!lit[i]}
                stop={i === stop}
                onSelect={onSelect}
                onHover={setHover}
                pointed={pointed}
              />
            </div>
          ))}
      <div className="cortex-at" {...at(layout.cx, layout.cy)} style={{ scale: orbScale(view.k, cards) }}>
        <button
          type="button"
          aria-pressed={selected === CORTEX}
          aria-label={`Cortex, ${home.line.toLowerCase()}`}
          onClick={() => onSelect(CORTEX)}
          className="group absolute flex cursor-pointer flex-col items-center rounded-full outline-none"
        >
          <span
            className={cn(
              "absolute bottom-full mb-3.5 flex flex-col items-center whitespace-nowrap",
              // Lights can sit under it, and a click there is for them.
              !cards && "pointer-events-none",
            )}
          >
            <span className="text-base leading-5 font-semibold text-foreground">Cortex</span>
            <span className="mt-0.5 text-xs text-muted-foreground">{home.line}</span>
          </span>
          <span className="relative rounded-full transition-transform duration-300 group-hover:scale-[1.03] group-focus-visible:ring-2 group-focus-visible:ring-ring motion-reduce:transition-none">
            <span
              aria-hidden
              className={cn(
                "cortex-ring absolute -inset-2 rounded-full transition-opacity",
                selected === CORTEX ? "opacity-100" : "opacity-0",
              )}
            />
            <Orb home={home.icon} size={layout.orb} drawn />
          </span>
        </button>
      </div>
      {cards || view.level !== "far" ? null : (
        <Names
          machines={machines}
          layout={layout}
          k={view.k}
          width={layout.width}
          lit={lit}
          hover={hover}
          selected={selected}
          narrowed={narrow}
        />
      )}
      {layout.add ? (
        <div className="cortex-at" {...at(layout.add.x, layout.add.y, true)}>
          <button
            id="server.fleet.add"
            type="button"
            disabled={!onAdd}
            onClick={() => onAdd?.()}
            className="absolute flex h-[52px] cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-muted-foreground/35 bg-card/40 text-sm whitespace-nowrap text-muted-foreground transition-colors outline-none hover:border-muted-foreground/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
            style={{ width: layout.cell }}
          >
            <PlusIcon aria-hidden className="size-4" />
            Add machine
          </button>
        </div>
      ) : null}
      {narrow && !lit.some(Boolean) ? (
        <p
          role="status"
          className="absolute bottom-5 m-0 -translate-x-1/2 text-sm whitespace-nowrap text-muted-foreground"
          style={{ left: (frame.width - covered) / 2 }}
        >
          No machine matches
        </p>
      ) : null}
      {onExpand ? (
        <div data-fixed="" className={cn(TOOLS, "end-2 top-2")}>
          <Tool label="Open the large map" disabled={false} onClick={onExpand} data-expand="">
            <Maximize2Icon />
          </Tool>
        </div>
      ) : null}
      <div data-fixed="" className={cn(TOOLS, "bottom-3")} style={{ right: covered + 12 }}>
        <Tool label="Zoom out" disabled={view.k <= min + 0.01} onClick={() => zoom(1 / 1.7)}>
          <MinusIcon />
        </Tool>
        <Tool label="Zoom in" disabled={view.k >= max - 0.03} onClick={() => zoom(1.7)}>
          <PlusIcon />
        </Tool>
        <Tool label="Show everything" disabled={view.home} onClick={reset}>
          <FocusIcon />
        </Tool>
      </div>
    </div>
  );
}

const TOOLS =
  "absolute flex cursor-default items-center gap-0.5 rounded-lg border bg-popover/85 p-0.5 shadow-sm backdrop-blur-sm";

const Tool = ({
  label,
  disabled,
  onClick,
  children,
  ...marks
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
  "data-expand"?: string;
}) => (
  <Button
    size="icon-xs"
    variant="ghost-muted"
    aria-label={label}
    title={label}
    disabled={disabled}
    onClick={onClick}
    {...marks}
  >
    {children}
  </Button>
);

interface NodeProps {
  machine: MachineView;
  index: number;
  selected: boolean;
  onSelect: (id: string) => void;
}

const Box = memo(function Box({ machine, index, width, selected, onSelect }: NodeProps & { width: number }) {
  return (
    <button
      type="button"
      data-machine={machine.id}
      data-at={index}
      aria-pressed={selected}
      onClick={() => onSelect(machine.id)}
      className="cortex-arrive group absolute cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
      style={{ width }}
    >
      <Face machine={machine} selected={selected} />
    </button>
  );
});

function Face({ machine, selected }: { machine: MachineView; selected: boolean }) {
  const away = machine.state === "offline" || machine.state === "connecting";
  return (
    <span
      className={cn(
        "cortex-card flex h-[52px] w-full items-center gap-2.5 rounded-xl border px-2.5 text-start shadow-sm transition-[border-color,box-shadow] group-hover:border-primary/60 motion-reduce:transition-none",
        away && "border-dashed",
        selected &&
          "border-primary shadow-[0_0_0_1px_var(--primary),0_0_22px_color-mix(in_srgb,var(--primary)_28%,transparent)]",
      )}
    >
      <span className={cn("flex", away && "opacity-50")}>
        <MachineTile kind={machine.kind} />
      </span>
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate text-sm leading-5 font-medium",
            away ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {machine.name}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT[machine.state])} />
          <span className="truncate" title={machine.line}>
            {machine.state === "working" ? `${machine.running} running` : machine.line}
          </span>
        </span>
      </span>
    </span>
  );
}

/** How wide the round place to click a light is. */
const roomOf = (level: Level, cell: number) => (level === "far" ? Math.min(32, Math.max(16, cell)) : 36);

const Star = memo(function Star({
  machine,
  index,
  cell,
  level,
  near,
  selected,
  dim,
  stop,
  onSelect,
  onHover,
  pointed,
}: NodeProps & {
  cell: number;
  level: Level;
  near: boolean;
  dim: boolean;
  stop: boolean;
  onHover: Dispatch<SetStateAction<string | null>>;
  pointed: (e: MouseEvent<HTMLElement>, id: string) => string;
}) {
  const point = (e: MouseEvent<HTMLElement>) => onHover(pointed(e, machine.id));
  // Only its own: a press takes the focus from the last one picked, and must not send the one pressed to the back.
  const blur = () => onHover((id) => (id === machine.id ? null : id));
  const boxed = level === "boxes" && near;
  const size =
    Math.max(5, Math.min(12, cell * 0.34)) + (machine.state === "attention" ? 2 : 0) + (level === "far" ? 0 : 3);
  const room = roomOf(level, cell);
  return (
    <button
      type="button"
      data-machine={machine.id}
      data-at={index}
      data-dim={dim || undefined}
      data-boxed={boxed || undefined}
      aria-pressed={selected}
      aria-label={`${machine.name}, ${machine.line}`}
      tabIndex={stop ? 0 : -1}
      onClick={(e) => onSelect(pointed(e, machine.id))}
      // The one pointed at comes to the front (z-10), so its own button then has the pointer.
      onMouseEnter={point}
      onMouseMove={point}
      onMouseLeave={() => onHover(null)}
      onFocus={(e) => isKeyboardFocus(e.currentTarget) && onHover(machine.id)}
      onBlur={blur}
      className={cn(
        "group absolute flex cursor-pointer items-center justify-center outline-none transition-opacity duration-300 motion-reduce:transition-none",
        boxed ? "rounded-xl focus-visible:ring-2 focus-visible:ring-ring" : "rounded-full",
        dim && "opacity-15",
      )}
      style={boxed ? { width: 150, height: 52 } : { width: room, height: room }}
    >
      {boxed ? (
        <span className="cortex-arrive block w-full">
          <Face machine={machine} selected={selected} />
        </span>
      ) : (
        <>
          <span
            className={cn(
              "shrink-0 rounded-full transition-[width,height,scale] group-hover:scale-150 group-focus-visible:scale-150 motion-reduce:transition-none",
              // One hue here: hundreds of green dots would drown out the few that need you.
              machine.state === "attention"
                ? "bg-warning"
                : machine.state === "working"
                  ? "cortex-light"
                  : machine.state === "ready"
                    ? "cortex-light cortex-light-resting"
                    : "border border-muted-foreground/60",
              machine.state === "attention" && "shadow-[0_0_0_3px_color-mix(in_srgb,var(--warning)_24%,transparent)]",
              selected && "outline-2 outline-offset-3 outline-primary",
            )}
            style={{ width: size, height: size }}
          />
          {level === "names" && near ? (
            <span
              data-name=""
              className={cn(
                "cortex-arrive absolute top-full -mt-1.5 text-xs whitespace-nowrap",
                selected
                  ? "text-foreground"
                  : machine.state === "attention"
                    ? "text-warning-foreground"
                    : "text-muted-foreground",
              )}
            >
              {machine.name}
            </span>
          ) : null}
        </>
      )}
    </button>
  );
});

/** From far out, names on the lights that matter: what needs you, what a search leaves, the one picked or pointed at. */
function Names({
  machines,
  layout,
  k,
  width,
  lit,
  hover,
  selected,
  narrowed,
}: {
  machines: readonly MachineView[];
  layout: MapLayout;
  k: number;
  width: number;
  lit: readonly boolean[];
  hover: string | null;
  selected: string;
  narrowed: boolean;
}) {
  const shown = useMemo(() => {
    const c = { x: layout.cx * k, y: layout.cy * k };
    const boxes: Array<{ l: number; t: number; r: number; b: number }> = [
      { l: c.x - 100, t: c.y - 105, r: c.x + 100, b: c.y + 55 },
    ];
    const out: Array<{ i: number; dx: number; dy: number }> = [];
    const place = (i: number, must = false) => {
      const x = layout.spots[i]!.x * k;
      const y = layout.spots[i]!.y * k;
      const w = machines[i]!.name.length * 6.6 + 16;
      const off = Math.max(9, layout.cell * 0.34) + w / 2;
      const beside = x > (width * k) / 2 ? [off, -off] : [-off, off];
      for (const [dx, dy] of [...beside.map((d) => [d, 0] as const), [0, -20] as const, [0, 20] as const]) {
        const box = { l: x + dx - w / 2, t: y + dy - 11, r: x + dx + w / 2, b: y + dy + 11 };
        if (box.l < 6 || box.r > width * k - 6) continue;
        if (!must && boxes.some((o) => box.l < o.r + 4 && box.r > o.l - 4 && box.t < o.b + 3 && box.b > o.t - 3))
          continue;
        boxes.push(box);
        out.push({ i, dx, dy });
        return;
      }
    };
    const picked = machines.findIndex((m) => m.id === selected);
    if (picked >= 0) place(picked, true);
    const wanted = machines.flatMap((m, i) =>
      lit[i] && i !== picked && (narrowed || m.state === "attention") ? [i] : [],
    );
    if (wanted.length <= 24) wanted.forEach((i) => place(i));
    return out;
  }, [machines, layout, k, width, lit, selected, narrowed]);
  const over = hover === null ? -1 : machines.findIndex((m) => m.id === hover);
  const spot = layout.spots[over];
  return (
    <>
      {shown.map(({ i, dx, dy }) => (
        <div
          key={machines[i]!.id}
          aria-hidden
          className="cortex-at pointer-events-none"
          {...at(layout.spots[i]!.x, layout.spots[i]!.y)}
        >
          <span
            className={cn(
              "absolute rounded-md border bg-card/90 px-1.5 py-0.5 text-xs whitespace-nowrap",
              machines[i]!.id === selected ? "border-primary text-foreground" : "border-border/70 text-foreground/80",
            )}
            style={{ left: dx, top: dy }}
          >
            {machines[i]!.name}
          </span>
        </div>
      ))}
      {spot ? (
        <div aria-hidden className="cortex-at pointer-events-none z-20" {...at(spot.x, spot.y)}>
          <span
            className="absolute rounded-lg border bg-popover px-2.5 py-1.5 text-center text-xs whitespace-nowrap text-popover-foreground shadow-md"
            style={{ top: spot.y < 80 ? 40 : -40, left: spot.x < 90 ? 60 : spot.x > width - 90 ? -60 : 0 }}
          >
            <span className="block font-medium">{machines[over]!.name}</span>
            <span className="block text-muted-foreground">{machines[over]!.line}</span>
          </span>
        </div>
      ) : null}
    </>
  );
}
