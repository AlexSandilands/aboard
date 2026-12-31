import { BRAND } from "@repo/contracts";
import { SidebarStageBackdrop } from "~/components/SidebarStageBackdrop";
import { useSidebar } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { SidebarSizeButton } from "./SidebarSizeButton";

/**
 * The titlebar row of the sidebar: stage art, the button that changes its size and the wordmark, which the rail has no room for.
 * A Mac's traffic lights are at the start of it: the full sidebar has its contents after them, the rail its button below.
 */
export function SidebarBrandRow() {
  const { rail } = useSidebar();
  return (
    <div
      className={
        rail
          ? "drag-region stage-ink relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-center wco-start:h-[calc(var(--workspace-topbar-height)+2rem)] wco-start:pt-(--workspace-topbar-height)"
          : "drag-region stage-ink relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 ps-[max(0.5rem,var(--workspace-native-controls-start))] pe-2"
      }
    >
      {/* On under a phone's status bar and notch, which the sidebar keeps its contents clear of. */}
      <SidebarStageBackdrop className="top-[calc(-1*env(safe-area-inset-top))] left-[calc(-1*env(safe-area-inset-left))] h-[calc(env(safe-area-inset-top)+var(--workspace-topbar-height)+44px)]" />
      {/* Below a Mac's traffic lights the art has faded out, so the button there has the sidebar's own ink. */}
      <SidebarSizeButton
        className={cn("relative z-10 text-[var(--stage-ink)]", rail && "wco-start:text-sidebar-foreground")}
      />
      {rail ? null : (
        <span className="relative z-10 min-w-0 flex-1 truncate text-sm font-medium tracking-tight text-[var(--stage-ink)]">
          {BRAND.name}
        </span>
      )}
    </div>
  );
}
