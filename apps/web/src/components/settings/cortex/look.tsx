// What Cortex and a machine look like, on the map, in the list and above their settings.
import type { MachineKind } from "@repo/contracts";
import { drawCore } from "@repo/contracts/cortex-look";
import { CloudIcon, LaptopIcon, MonitorIcon, ServerIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { cn } from "~/lib/utils";
import type { CortexHome, MachineState } from "./machines.logic";
import { rgbOf } from "./rgbOf";

const HOMES = { laptop: LaptopIcon, server: ServerIcon, cloud: CloudIcon };
const KINDS = { desktop: MonitorIcon, laptop: LaptopIcon, server: ServerIcon };

/** Cortex itself, with where it runs in its middle. On the map (`drawn`) the map draws it, so only the icon is here. */
export function Orb({ home, size, drawn = false }: { home: CortexHome["icon"]; size: number; drawn?: boolean }) {
  const Icon = HOMES[home];
  const icon = size * (drawn ? 0.29 : 0.34);
  return (
    <span
      aria-hidden
      className="relative inline-flex shrink-0 items-center justify-center rounded-full"
      style={{ width: size, height: size }}
    >
      {drawn ? null : <Still size={size} />}
      <Icon
        className="relative text-white"
        style={{ width: icon, height: icon, filter: "drop-shadow(0 0 5px var(--primary))" }}
        strokeWidth={size > 60 ? 1.7 : 2.2}
      />
    </span>
  );
}

/** The small one beside its name: one moment of what the map shows. */
function Still({ size }: { size: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const room = size * 1.7;
  useEffect(() => {
    const canvas = ref.current!;
    const paint = () => {
      const ratio = Math.max(2, devicePixelRatio || 1);
      canvas.width = canvas.height = Math.round(room * ratio);
      const ctx = canvas.getContext("2d")!;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      const r = (size / 2) * 0.96;
      drawCore(ctx, "small", {
        x: room / 2,
        y: room / 2,
        r,
        t: 4,
        glow: rgbOf(getComputedStyle(canvas).color),
        dark: document.documentElement.classList.contains("dark"),
        busy: 0,
      });
    };
    paint();
    const theme = new MutationObserver(paint);
    theme.observe(document.documentElement, { attributeFilter: ["class", "style", "data-theme-id"] });
    return () => theme.disconnect();
  }, [room, size]);
  return (
    <canvas
      ref={ref}
      className="cortex-sky pointer-events-none absolute"
      style={{ width: room, height: room, left: (size - room) / 2, top: (size - room) / 2, maxWidth: "none" }}
    />
  );
}

export function MachineTile({ kind, large = false }: { kind: MachineKind; large?: boolean }) {
  const Icon = KINDS[kind];
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg bg-foreground/6 text-foreground/80 dark:bg-foreground/8",
        large ? "size-10" : "size-6",
      )}
    >
      <Icon className={large ? "size-5" : "size-3.5"} />
    </span>
  );
}

export const STATUS_DOT: Record<MachineState, string> = {
  ready: "bg-success",
  working: "bg-primary",
  attention: "bg-warning",
  offline: "bg-mark-faint-40",
  connecting: "bg-mark-faint-40",
  resting: "border border-muted-foreground/70 light:border-muted-foreground bg-transparent",
};
