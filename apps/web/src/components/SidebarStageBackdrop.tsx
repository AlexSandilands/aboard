import type { ComponentType } from "react";
import { cn } from "~/lib/utils";
import { useAppearance } from "~/state/ui";
import { AuroraArt } from "./stage/AuroraArt";
import { BlackArt } from "./stage/BlackArt";
import { CardsArt } from "./stage/CardsArt";
import { CircuitArt } from "./stage/CircuitArt";
import { DuskArt } from "./stage/DuskArt";
import { FireflyArt } from "./stage/FireflyArt";
import { HexArt, HexMonoArt } from "./stage/HexArt";
import { NightlyArt } from "./stage/NightlyArt";
import { type StageBannerId, resolveStageBanner } from "./stage/stageBanner.logic";

const STAGE_ART: Record<StageBannerId, ComponentType | null> = {
  nightly: NightlyArt,
  aurora: AuroraArt,
  dusk: DuskArt,
  circuit: CircuitArt,
  cards: CardsArt,
  hex: HexArt,
  "hex-mono": HexMonoArt,
  firefly: FireflyArt,
  black: BlackArt,
  none: null,
};

/**
 * Header art for the sidebar. Static; no animation. Shows the user's banner unless one is passed.
 * It runs 44px past the top bar, to fade out behind the first heading: the desktop app's bar is shorter.
 * Put `stage-ink` on the container and colour text with `--stage-ink` so it stays legible.
 */
export function SidebarStageBackdrop({ banner, className }: { banner?: StageBannerId; className?: string }) {
  const choice = useAppearance((s) => s.banner);
  const Art = STAGE_ART[banner ?? resolveStageBanner(choice)];
  if (!Art) return null;
  return (
    <div
      aria-hidden
      className={cn(
        "sidebar-stage-backdrop pointer-events-none absolute inset-x-0 top-0 z-0 h-[calc(var(--workspace-topbar-height)+44px)] select-none overflow-hidden",
        className,
      )}
    >
      <Art />
    </div>
  );
}
