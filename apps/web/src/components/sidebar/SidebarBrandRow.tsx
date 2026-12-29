import { BRAND } from "@repo/contracts";
import { SidebarStageBackdrop } from "~/components/SidebarStageBackdrop";
import { useSidebar } from "~/components/ui/sidebar";
import { SidebarSizeButton } from "./SidebarSizeButton";

/** The titlebar row of the sidebar: stage art, the button that changes its size and the wordmark, which the rail has no room for. */
export function SidebarBrandRow() {
  const { rail } = useSidebar();
  return (
    <div
      className={
        rail
          ? "drag-region stage-ink relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-center"
          : "drag-region stage-ink relative flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1.5 ps-2 pe-2"
      }
    >
      <SidebarStageBackdrop />
      <SidebarSizeButton className="relative z-10 text-[var(--stage-ink)]" />
      {rail ? null : (
        <span className="relative z-10 min-w-0 flex-1 truncate text-sm font-medium tracking-tight text-[var(--stage-ink)]">
          {BRAND.name}
        </span>
      )}
    </div>
  );
}
